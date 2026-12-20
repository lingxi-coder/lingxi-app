import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DesktopControl, type Dependencies, type Link } from '../src/main/bots/desktopControl';
import { type DesktopRuntime } from '../src/main/bots/desktopRun';
import { DeviceRows } from '../src/renderer/components/BotDesktop';
import type { RemoteViewer } from '../src/main/remoteControl/gateway';
import type { Target } from '../src/shared/botDesktop';
import type { RemoteObserver } from '../src/main/bridgeTypes';
import { SessionGateway } from '../src/main/remoteControl/sessionGateway';
Object.assign(globalThis, { React });

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const viewer = (): RemoteViewer => ({ device_id:'mock', device_name:'test', account_uid:'sim', host_id:'fake', platform:'web', conn_id:'test', desktopOnly:true });
const row = (id: string): Target => ({ id, name:'Mac ' + id, allowed:false, status:'ready' });
const grant = (id = 'local', bot = 'A') => ({ action:'grant', bot, id });
const start = (id = 'local') => ({ action:'start', id, bot:'A', session:'s', observeOnly:true, task:'看看模拟计算器显示什么' });
const list = { action:'list', bot:'A' };
function fixture() {
  const sent: string[] = [], cancelled: number[] = [], phases: string[] = [];
  let stop: () => void = () => {};
  let observer: RemoteObserver | undefined;
  let turn = 0;
  const emit = (event: unknown) => observer?.({ type:'event', envelope: { event } } as never);
  const runtime: DesktopRuntime = {
    async desktopStatus() { return { review:null, blocked:0 }; }, async decideDesktop() { assert.fail('unexpected action'); },
    sessionId:'s', hasActiveWork:false, pendingInteractions:0,
    observeRemote(fn) { observer = fn; return () => { observer = undefined; }; },
    sendPrompt(text, _images, id, _context, _source, admission) {
      admission!.authorize!();
      sent.push(String(text)); turn = Number(id);
      emit({ type:'turn_started', turn_id:turn });
    },
    cancelTurn(id) { assert.equal(id, turn); cancelled.push(Number(id)); emit({ type:'turn_ended', outcome:{ type:'cancelled' } }); },
  };
  const deps: Dependencies = {
    foreground: () => ({ bot:'A', name:'Executor', runtime, shared:true }),
    botName: id => 'Fake ' + id, local: () => 'ready', account: () => 'sim',
    now: () => 1, discover: async () => [row('one'), row('two'), { ...row('three'), status:'offline' }],
    connect() { throw new Error('No network'); }, consent: async () => true,
    surface: {
      confirm: async () => true, review: async () => false,
      async show(cb) { stop = cb; return { update: p => phases.push(p), close: () => phases.push('closed') }; },
      echo() {},
    },
  };
  const control = new DesktopControl(deps);
  return { deps, control, sent, cancelled, emit, phases, stop: () => stop(), pending: () => observer?.({ type:'pending' }) };
}
function simulatedLink(target: DesktopControl): Link {
  const v = viewer();
  let notify = (_state: Link['state']) => {};
  return {
    state:{ phase:'connecting' },
    subscribe(fn) { notify = fn; return () => {}; },
    start() { this.state = { phase:'ready' }; notify(this.state); },
    stop() { target.close(v); },
    async desktopRequest(params) { return target.receive(v, params); },
  };
}
test('no implicit grant, no cross-Bot or cross-chat start, no silent fallback', async () => {
  const { control:c, deps, sent } = fixture();
  await assert.rejects(c.execute(start()));
  deps.consent = async () => false;
  assert.equal((await c.execute(grant())).targets[0].allowed, false);
  deps.consent = async () => true;
  await c.execute(grant());
  await assert.rejects(c.execute({ ...start(), bot:'B' }));
  await assert.rejects(c.execute({ ...start(), session:'other' }));
  await assert.rejects(c.execute({ ...start(), task:'fake\ncommand' }));
  deps.local = () => 'disabled';
  await assert.rejects(c.execute(start()));
  assert.deepEqual(sent, []);
});
test('shows tool phases and stops exactly its turn from the floating button', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(start());
  await tick();
  assert.match(f.sent[0], /模拟计算器/);
  await assert.rejects(f.control.execute(start()));
  for (const tool of ['app_screenshot','app_click']) f.emit({ type:'tool_use_started', tool:'mcp__computer-use__'+tool });
  f.stop(); f.stop();
  assert.deepEqual(f.phases, ['working','observing','acting','stopping','closed']);
  assert.equal(f.cancelled.length, 1);
  assert.equal((await f.control.execute(list)).targets[0].phase, 'stopped');
});
test('revocation during confirmation prevents a late positive answer', async () => {
  const f = fixture();
  let resolve!: (ok: boolean) => void;
  f.deps.surface.confirm = () => new Promise(r => { resolve = r; });
  await f.control.execute(grant());
  await f.control.execute(start());
  await f.control.execute({ ...grant(), action:'revoke' });
  resolve(true); await tick();
  assert.equal(f.sent.length, 0);
  assert.equal((await f.control.execute(list)).targets[0].allowed, false);
});
test('simulated settings grant and revoke, isolated concurrent targets, status and stop', async () => {
  const f = fixture(), one = fixture(), two = fixture();
  for (const remote of [one,two]) await remote.control.execute(grant());
  f.deps.connect = (_, id) => simulatedLink(id === 'one' ? one.control : two.control);
  const c = f.control;
  await c.execute({ ...list, action:'discover' });
  await assert.rejects(c.execute(grant('three')));
  for (const id of ['one','two']) await c.execute(grant(id));
  await tick();
  await c.execute(start('one'));
  await tick();
  assert.equal(one.sent.length, 1);
  assert.equal(two.sent.length, 0);
  await c.execute(start('two'));
  await tick(); c.tick(); await tick();
  const view = await c.execute(list);
  const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit:true, pending:false, zh:true, send() {} }));
  for (const label of ['本机','未授权','离线','已授权','Mac one','Mac two','Executor','停止','撤销','处理中']) assert.ok(html.includes(label), label);
  assert.ok((await c.execute({ ...list, bot:'B' })).targets.every(t => !t.allowed));
  await c.execute({ ...grant('one'), action:'stop' });
  assert.equal(one.cancelled.length, 1);
  assert.equal(two.cancelled.length, 0);
  await c.execute({ ...grant('two'), action:'revoke' });
  assert.equal(two.cancelled.length, 1);
  await assert.rejects(c.execute(start('two')));
  assert.equal(f.sent.length, 0);
});
test('paired viewer is pinned, cannot replay or use ordinary Remote Control methods, expires on heartbeat loss', async () => {
  const f = fixture(), v = viewer(), c = f.control;
  await c.execute(grant());
  const gateway = Object.assign(Object.create(SessionGateway.prototype), { deps:{ desktop:c } });
  await assert.rejects(gateway.handle(v, 'prompt.send', {}, {}), /Desktop assistance only/);
  assert.throws(() => c.receive({ ...v, desktopOnly:undefined }, { version:2, action:'poll', seq:0 }));
  assert.throws(() => c.receive({ ...v, account_uid:'other' }, { version:2, action:'poll', seq:0 }));
  await gateway.handle(v, 'bot.desktop', { version:2, action:'poll', seq:0 }, {});
  const command = { version:2, action:'start', observeOnly:true, seq:1, task:'check mock' };
  c.receive(v, command); await tick();
  assert.throws(() => c.receive(v, command));
  assert.equal(f.sent.length, 1);
  f.deps.now = () => 13000;
  c.tick();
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
      state:{ phase:'connecting' }, subscribe(fn) { notify = fn; return () => {}; },
      start() { notify({ phase:'awaiting_approval', pairingCode:'000000' }); },
      stop() { closed = true; }, async desktopRequest() { assert.fail('no RPC before approval'); },
    };
  };
  let view = await f.control.execute({ ...list, action:'discover' });
  let action!: Promise<typeof view>;
  function click(label: string) {
    const data = DeviceRows({ view, edit:true, pending:false, zh:true,
      send: (command, id) => { action = f.control.execute({ ...list, id, action:command }); } });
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
  const poll = { version:2, action:'poll', seq:0 };
  f.control.receive(v, poll);
  await f.control.execute({ ...grant(), action:'revoke' });
  await f.control.execute(grant());
  assert.throws(() => f.control.receive(v, poll));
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
  target.control.receive(v, { version:2, action:'poll', seq:0 });
  target.control.receive(v, { version:2, action:'start', observeOnly:true, seq:1, task:'test' });
  await tick();
  Object.assign(target.deps.foreground()!.runtime, { pendingInteractions:1 });
  target.pending();
  assert.equal(target.phases.at(-1), 'approval');
  target.control.close(v);
  assert.equal(target.cancelled.length, 1);
});

test('leaving the source chat releases its remote task and grant', async () => {
  const source = fixture(), target = fixture();
  await target.control.execute(grant());
  source.deps.connect = () => simulatedLink(target.control);
  await source.control.execute({ ...list, action:'discover' });
  await source.control.execute(grant('one'));
  await tick();
  await source.control.execute(start('one'));
  await tick();
  source.deps.foreground = () => undefined;
  source.control.tick();
  await tick();
  assert.equal(target.cancelled.length, 1);
  assert.equal((await source.control.execute(list)).targets.find(t => t.id === 'one')?.allowed, false);
});

test('completion releases the panel and changing to bypass cancels a subsequent turn', async () => {
  const f = fixture();
  await f.control.execute(grant());
  await f.control.execute(start()); await tick();
  f.emit({ type:'turn_ended', outcome:{ type:'completed' } });
  assert.equal((await f.control.execute(list)).targets[0].phase, 'ended');
  assert.equal(f.phases.at(-1), 'closed');
  await f.control.execute(start()); await tick();
  f.emit({ type:'permission_mode_changed', mode:'bypassPermissions' });
  assert.equal(f.cancelled.length, 1);
});

test('native review includes target and complete input, hides misleading directions and refuses unknown actions', async () => {
  const { desktopReview } = await import('../src/main/bots/desktopReview');
  const proposed = { app:'Mock', window_id:7, element_index:4, text:'abc\u202etext', overwrite_existing:true };
  const details = desktopReview('app_type',JSON.stringify(proposed),true)!;
  assert.equal(details.title,'输入文字');
  for (const item of ['Mock','窗口  7','控件编号  4','abc\\u{202e}text','覆盖原文  true']) assert.ok(details.detail.includes(item));
  assert.equal(desktopReview('app_batch','{}',true),undefined);
  assert.equal(desktopReview('app_click','{',true),undefined);
});

test('rejects older peers before sending instructions and refuses a missing observation mode', async () => {
  const f = fixture();
  const commands: any[] = [];
  f.deps.connect = () => {
    const link = simulatedLink(f.control);
    link.desktopRequest = async command => { commands.push(command); return { executor:'old', seq:0 }; };
    return link;
  };
  await f.control.execute({ ...list, action:'discover' });
  await f.control.execute(grant('one'));
  await tick();
  await assert.rejects(f.control.execute(start('one')));
  assert.deepEqual(commands.map(c => c.action), ['poll']);
  await f.control.execute(grant());
  await assert.rejects(f.control.execute({ ...start(), observeOnly:undefined }));
  assert.throws(() => f.control.receive(viewer(),{action:'poll',seq:0}));
});

test('late native decision after revoking a remote grant is never forwarded to Rust', async () => {
  const f = fixture();
  const runtime = f.deps.foreground()!.runtime;
  runtime.desktopStatus = async () => ({ review:{id:5, action:'app_click', input:'{}'}, blocked:0 });
  let release!: (value:boolean) => void;
  let decisions = 0;
  runtime.decideDesktop = async () => { decisions++; };
  f.deps.surface.review = async () => new Promise(resolve => { release = resolve; });
  await f.control.execute(grant());
  const v = viewer();
  f.control.receive(v,{version:2,action:'poll',seq:0});
  f.control.receive(v,{version:2,action:'start',seq:1,observeOnly:false,task:'mock'});
  await tick();
  assert.equal(f.phases.at(-1),'approval');
  f.control.close(v);
  release(true);
  await tick();
  assert.equal(decisions,0);
  assert.equal(f.cancelled.length,1);
});

test('a busy remote reports its state without consuming or losing authorization', async () => {
  const f = fixture(), remote = fixture();
  const runtime = remote.deps.foreground()!.runtime;
  Object.assign(runtime,{hasActiveWork:true});
  await remote.control.execute(grant());
  f.deps.connect = () => simulatedLink(remote.control);
  await f.control.execute({...list,action:'discover'});
  await f.control.execute(grant('one'));
  await tick();
  const before = await f.control.execute(list);
  assert.equal(before.targets.find(r => r.id === 'one')?.occupied,true);
  await assert.rejects(f.control.execute(start('one')));
  Object.assign(runtime,{hasActiveWork:false});
  f.control.tick(); await tick();
  await f.control.execute(start('one')); await tick();
  assert.equal(remote.sent.length,1);
  f.control.shutdown();
});

test('a delayed poll cannot overwrite a newer stop confirmation', async () => {
  const f = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  f.deps.connect = () => link;
  await f.control.execute({...list,action:'discover'});
  await f.control.execute(grant('one'));
  await tick(); await f.control.execute(start('one')); await tick();
  const request = link.desktopRequest.bind(link);
  let complete!: () => void;
  link.desktopRequest = async (params:any) => {
    const response = await request(params);
    if (params.action === 'poll') await new Promise<void>(resolve => { complete = resolve; });
    return response;
  };
  f.control.tick(); await tick();
  await f.control.execute({ ...grant('one'), action:'stop' });
  complete(); await tick();
  assert.equal((await f.control.execute(list)).targets.find(t => t.id === 'one')?.phase,'stopped');
});

test('unsupported engine never falls back to send_prompt and does not journal a rejected task', async () => {
  const { SessionRuntime } = await import('../src/main/bridge');
  const { BridgeClient } = await import('@lingxi/bridge-client');
  let admitted = 0;
  const runtime = new SessionRuntime({ sessionId:'sim', projectPath:'/mock',
    launchConfig:() => ({ workspace:'/mock', trusted:true }), onPromptAdmitted:() => { admitted++; } });
  const client = new BridgeClient();
  const internal = runtime as any;
  internal.activeWorkspace = '/mock';
  internal.wireClient(client,internal.generation);
  const methods: string[] = [];
  (client as any).sendFrame = ({payload}: any) => {
    methods.push(payload.method);
    if (payload.method === 'desktop_assistance') {
      (client as any).onMessage(JSON.stringify({ type:'response', payload:{ id:payload.id,result:{} } }));
    }
  };
  await assert.rejects(Promise.resolve(runtime.sendPrompt('test',[],7,undefined,undefined,
    { requireIdleFor:'desktop', observeOnly:true })),/not admitted/);
  assert.deepEqual(methods,['desktop_assistance','cancel']);
  assert.equal(runtime.turnActive,false);
  assert.equal(admitted,0);
});

test('denial stops the turn and no stale answer is accepted after the session changes', async () => {
  const f = fixture();
  const decisions: boolean[] = [];
  const runtime = f.deps.foreground()!.runtime;
  runtime.desktopStatus = async () => ({ review:{ id:4,action:'app_click', input:'{}' },blocked:0 });
  runtime.decideDesktop = async (_, id, allow) => { assert.equal(id,4); decisions.push(allow); };
  await f.control.execute(grant());
  await f.control.execute({ ...start(), observeOnly:false });
  await tick();
  assert.deepEqual(decisions,[false]);
  assert.equal(f.cancelled.length,1);
  assert.equal((await f.control.execute(list)).targets[0].phase,'stopped');
});

test('pending grants cannot survive revoke, shutdown or a change of device availability', async () => {
  for (const change of ['revoke','shutdown','disabled']) {
    const f = fixture();
    let decide!: (allowed: boolean) => void;
    let signal!: AbortSignal;
    f.deps.consent = async (_, __, s) => { signal = s; return new Promise(resolve => { decide = resolve; }); };
    const granting = f.control.execute(grant());
    if (change === 'revoke') await f.control.execute({ ...grant(), action:'revoke' });
    if (change === 'shutdown') f.control.shutdown();
    if (change === 'disabled') f.deps.local = () => 'disabled';
    else assert.ok(signal.aborted);
    decide(true);
    await assert.rejects(granting);
    assert.equal((await f.control.execute(list)).targets[0].allowed, false);
  }
});

test('rapid foreground changes retire the remote binding even between two heartbeats', async () => {
  const f = fixture(), peer = viewer();
  await f.control.execute(grant());
  f.control.receive(peer,{version:2,action:'poll',seq:0});
  f.control.receive(peer,{version:2,action:'start',seq:1,observeOnly:true,task:'simulation'});
  await tick();
  f.control.foregroundChanged();
  f.control.foregroundChanged();
  assert.equal(f.cancelled.length,1);
  assert.throws(() => f.control.receive(peer,{version:2,action:'poll',seq:0}));
  await f.control.execute(start());
  await tick();
  f.control.foregroundChanged();
  assert.equal(f.cancelled.length,2);
});

test('review keeps the lease alive, closes on withdrawal and ignores a late answer', async () => {
  const f = fixture(), runtime = f.deps.foreground()!.runtime;
  let polls = 0, dialogs = 0, decisions = 0;
  let release!: (answer: boolean) => void;
  let signal!: AbortSignal;
  runtime.desktopStatus = async () => ({ review:++polls < 3 ? { id:8, action:'app_click', input:'{}' } : null, blocked:0 });
  runtime.decideDesktop = async () => { decisions++; };
  f.deps.surface.review = async (_, __, ___, s) => {
    dialogs++;
    signal = s;
    return new Promise(resolve => { release = resolve; });
  };
  await f.control.execute(grant());
  await f.control.execute({ ...start(), observeOnly:false });
  for (let i = 0; i < 60 && polls < 3; ++i) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(dialogs,1);
  assert.ok(signal.aborted);
  release(true);
  await tick();
  assert.equal(decisions,0);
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
  assert.equal(f.phases.at(-1),'stopping');
  f.stop();
  assert.equal(writes,2);
  assert.equal(f.cancelled.length,1);
  assert.equal(f.phases.at(-1),'closed');
});

test('lost stop acknowledgement revokes immediately and leaves a visible warning', async () => {
  const f = fixture(), remote = fixture();
  await remote.control.execute(grant());
  const link = simulatedLink(remote.control);
  f.deps.connect = () => link;
  await f.control.execute({...list,action:'discover'});
  await f.control.execute(grant('one'));
  await tick();
  await f.control.execute(start('one')); await tick();
  link.desktopRequest = async () => { throw new Error('simulated disconnect'); };
  await f.control.execute({...grant('one'),action:'revoke'});
  await tick();
  const view = await f.control.execute(list);
  assert.equal(view.targets.find(t => t.id === 'one')?.allowed,false);
  const html = renderToStaticMarkup(React.createElement(DeviceRows, { view, edit:false, pending:false, zh:true, send() {} }));
  assert.match(html,/未确认停止/);
  await assert.rejects(f.control.execute(start('one')));
  assert.equal(remote.cancelled.length,1);
});

test('dedicated channel is constrained before Local Apps and forwards its abort signal', async () => {
  const { LocalAppsGateway } = await import('../src/main/remoteControl/localAppsGateway');
  const signal = new AbortController().signal;
  const gateway = new LocalAppsGateway({
    async handle(_viewer, method, _params, _channel, received) { assert.equal(received,signal); return method; },
    viewerClosed() {},
  }, {
    async list() { assert.fail('unexpected catalog'); }, async open() { assert.fail('unexpected app'); },
    viewerClosed() { assert.fail('unexpected cleanup'); },
  });
  const v = viewer();
  for (const method of ['apps.list','apps.open','prompt.send']) {
    await assert.rejects(gateway.handle(v,method,{},{} as never,signal),/Desktop assistance only/);
  }
  assert.equal(await gateway.handle(v,'bot.desktop',{},{} as never,signal),'bot.desktop');
  gateway.viewerClosed(v);
});

test('desktop IPC validates Bot identity and retains emergency controls when Bots are unavailable', async () => {
  const { BotsUi } = await import('../src/main/bots/rendererIpc');
  const { CH_BOT_DESKTOP } = await import('../src/shared/botDesktop');
  const ipc = new BotsUi({service:{assertAvailable(){ throw new Error('offline'); }},desktop:async (c: unknown) => c} as any)
    .handlers()[CH_BOT_DESKTOP]!;
  const bot = 'simulationBot000000001';
  assert.throws(() => ipc(grant()),/Bot id/);
  assert.throws(() => ipc({ ...grant(),bot,bypass:true }),/unsupported/);
  assert.throws(() => ipc({ ...grant(),bot }),/offline/);
  for (const action of ['stop','revoke']) {
    const command = { ...grant(),bot,action };
    assert.deepEqual(await ipc(command),command);
  }
});

test('workspace trust is rechecked before a review and cannot prevent cancelling the bound turn', async () => {
  const { SessionRuntime } = await import('../src/main/bridge');
  const runtime = new SessionRuntime({ sessionId:'sim', projectPath:'/mock',
    launchConfig:() => ({ workspace:'/mock', trusted:false }) });
  const cancelled: number[] = [];
  const client = { cancel(id: number) { cancelled.push(id); } };
  Object.assign(runtime, { activeWorkspace:'/mock', client, activeTurn:true, activeTurnId:11, desktopTurn:{id:11,client} });
  assert.throws(() => runtime.desktopStatus(11),/trust/);
  assert.throws(() => runtime.decideDesktop(11,2,true),/trust/);
  (runtime as any).pendingComputerAccessIds.set(2,true);
  assert.throws(() => runtime.revokeComputerAccess(),/trust/);
  assert.deepEqual(cancelled,[11]);
});

test('desktop pairing ignores remembered devices and cannot write permanent access or change scope', async () => {
  const { HostConnection } = await import('../src/main/remoteControl/connection');
  const { CLIENT_PROTOCOL_MAJOR, REMOTE_PROTOCOL_MAJOR } = await import('@lingxi/bridge-client/remote');
  const events: string[] = [];
  const connection = new HostConnection({
    connId:'test', uid:'sim', onChange() {}, hostInfo:{name:'mock'},
    approval:{ async request(req: any) {
      assert.equal(req.desktopOnly,true);
      assert.equal(req.alreadyApproved(),false);
      return {allowed:true};
    } },
    registry:{ isApproved() { assert.fail('persistent approval read'); }, approve() { assert.fail('registry write'); } },
    gateway:{ async handle(_v: unknown, method: string) { events.push(method); } },
  } as any) as any;
  // Skip transport and key creation entirely. Start at the local pairing sheet.
  Object.assign(connection,{
    viewer:viewer(), offer:{device:{id:'mock',name:'mock',platform:'web'}},
    peer:{files:{connected:true}}, kind:'webrtc',
    rpc:{ startKeepalive() {}, async notify(method: string) { events.push(method); } },
  });
  await connection.pair('000000');
  assert.equal(connection.approved,true);
  assert.equal(connection.channel.files,undefined);
  assert.throws(() => connection.onRequest('apps.list',{}),/Desktop assistance only/);
  await assert.rejects(connection.channel.request('file.open',{}),/Desktop assistance only/);
  await assert.rejects(connection.initialize({
    protocol:REMOTE_PROTOCOL_MAJOR, client_protocol_version:CLIENT_PROTOCOL_MAJOR, app:{platform:'web',version:'test'},
  }),/scope cannot change/);
  connection.channel.notify('session.updated',{});
  await connection.onNotification('bot.desktop',{});
  await connection.onRequest('bot.desktop',{});
  assert.deepEqual(events,['auth.approved','bot.desktop']);
});

test('confirmation distinguishes the local device from a remote label matching the executor', async () => {
  const f = fixture();
  const origins: boolean[] = [];
  f.deps.surface.confirm = async (_from,_to,_task,_signal,_observe,remote) => { origins.push(remote); return false; };
  await f.control.execute(grant());
  await f.control.execute(start());
  await tick();
  const v = { ...viewer(),device_name:'Executor' };
  f.control.receive(v,{version:2,action:'poll',seq:0});
  f.control.receive(v,{version:2,action:'start',seq:1,observeOnly:true,task:'mock'});
  await tick();
  assert.deepEqual(origins,[false,true]);
  assert.deepEqual(f.sent,[]);
});

test('changing the account during discovery discards the previous account’s devices', async () => {
  const f = fixture();
  let release!: (devices:Target[]) => void;
  f.deps.discover = () => new Promise(resolve => { release = resolve; });
  const response = f.control.execute({ ...list,action:'discover' });
  f.deps.account = () => 'another-simulation';
  f.control.revalidate();
  release([row('old')]);
  assert.deepEqual((await response).targets.map(target => target.id),['local']);
  await assert.rejects(f.control.execute(grant('old')));
});

test('desktop pairing explicitly identifies the grant and defaults to denial', async () => {
  const { ApprovalDialog } = await import('../src/main/remoteControl/approvalDialog');
  const dialog = new ApprovalDialog({
    show:async (box, desktopOnly) => {
      assert.equal(desktopOnly,true);
      assert.match(box.detail,/桌面协助|Desktop assistance/);
      assert.match(box.detail,/000 000/);
      assert.equal(box.cancelId,box.defaultId);
      return {response:box.defaultId};
    },
  });
  const result = await dialog.request({desktopOnly:true,deviceId:'mock',deviceName:'test',platform:'web',
    signal:new AbortController().signal,pairingCode:'000000'});
  assert.deepEqual(result,{ allowed:false, reason:'denied' });
  dialog.dispose();
});
