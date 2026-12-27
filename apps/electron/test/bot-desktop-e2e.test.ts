import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DesktopControl, Link } from '../src/main/bots/desktopControl';

// Invoke with LINGXI_DESKTOP_GATE_FIXTURE pointing to the offline Rust simulator.
// The transport is stdio. No real engine, desktop driver, identity or pairing key.
test('desktop settings → chat → two simulated targets → Rust action review → stop and revoke',
  { skip: !process.env.LINGXI_DESKTOP_GATE_FIXTURE, timeout: 50000 }, async t => {
    const [{ BridgeClient }, { SessionRuntime }, { DesktopControl }, { SessionGateway }, { CH_BOT_DESKTOP, CH_BOT_DESKTOP_CHANGED },
      { BotsUi }, { build }, { default: electron }, { MemoryRtdb, hostsPath }, { watchDirectory }] = await Promise.all([
        import('@lingxi/bridge-client'), import('../src/main/bridge'), import('../src/main/bots/desktopControl'),
        import('../src/main/remoteControl/sessionGateway'), import('../src/shared/botDesktop'), import('../src/main/bots/rendererIpc'),
        import('esbuild'), import('electron'), import('@lingxi/bridge-client/remote'), import('../src/main/bots/desktopDirectory'),
      ]);
    const db = new MemoryRtdb();
    const hostId = (name: string) => name.toLowerCase().padEnd(22, '0');
    for (const name of ['Studio', 'Laptop']) {
      const now = Date.now();
      await db.put(hostsPath('mock') + '/' + hostId(name), {
        v: 1, name, platform: 'darwin', app_version: 'test',
        client_protocol_version: 1, host_key: 'A'.repeat(43), online: true, last_seen: now, started_at: now
      });
    }
    const [{ HostController }, { SettingsStore }, { DiagnosticBuffer }] = await Promise.all([
      import('../src/main/host'), import('../src/main/settings'), import('../src/main/host-utils')]);
    const commands: string[] = [];
    const failures: string[] = [];
    const directory = mkdtempSync(join(tmpdir(), 'desktop-sim-'));
    const effects: string[] = [];
    const reviewed: string[] = [];
    const hosts = new Map<string, DesktopControl>();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    function host(name: string) {
      const child = spawn(process.env.LINGXI_DESKTOP_GATE_FIXTURE!, [], { stdio: ['pipe', 'pipe', 'inherit'] });
      t.after(() => { child.stdin.end(); });
      const client = new BridgeClient();
      const sessionId = 'simulation-' + name;
      const runtime = new SessionRuntime({
        sessionId, projectPath: directory,
        launchConfig: () => ({ workspace: directory, sessionId, trusted: true })
      });
      const bridge = runtime as any;
      Object.assign(bridge, { activeWorkspace: directory, state: { status: 'connected' } });
      bridge.wireClient(client, bridge.generation);
      const replies: Array<(result: unknown) => void> = [];
      const send = (params: object) => new Promise(resolve => {
        replies.push(resolve);
        child.stdin.write(JSON.stringify(params) + '\n');
      });
      let ended = false;
      let lostAck = false;
      const end = async (id: number, cancelled: boolean) => {
        if (ended) return;
        ended = true;
        await send({ action: 'end', turn_id: id });
        client.emit('event', {
          type: 'turn_ended', outcome: { type: cancelled ? 'cancelled' : 'completed' },
          cost: { total_usd: 0, input_tokens: 1, output_tokens: 1, api_calls: 1, formatted: '', by_account: [] }
        });
      };
      createInterface({ input: child.stdout }).on('line', line => {
        const result = JSON.parse(line);
        if (result.desktop_status) {
          (client as any).onMessage(JSON.stringify({ type: 'desktop_status', payload: result.desktop_status }));
          return;
        }
        if (!result.effect) return replies.shift()!(result.result);
        if (result.allowed) {
          effects.push(name + '/' + result.effect);
          void end(result.turn_id, false);
        }
      });
      (client as any).sendFrame = ({ payload: { method, id, params } }: any) => {
        if (params.action === 'capabilities') {
          assert.deepEqual(params, { action: 'capabilities' });
          commands.push('capabilities');
          (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id, result: { events: true, ordered_stop: true } } }));
          return;
        }
        if (params.action === 'start' && params.text.includes('模拟回执丢失')) {
          lostAck = true;
          ended = false;
          void send(params); // The engine admitted it, the receipt never arrives.
          return;
        }
        if (lostAck && (method === 'cancel' || params.action === 'stop') && failures.length < 8) {
          failures.push(method);
          throw new Error('simulated offline stop');
        }
        if (method === 'cancel') {
          void end(params.turn_id, true).then(() => {
            if (lostAck) (client as any).onMessage(JSON.stringify({ type: 'desktop_status', payload: { turn_id: params.turn_id, ended: true } }));
          });
          return;
        }
        assert.equal(method, 'desktop_assistance');
        commands.push(params.action);
        void send(params).then(result => {
          (client as any).onMessage(JSON.stringify({ type: 'response', payload: { id, result } }));
          if (params.action === 'start') {
            ended = false;
            assert.equal(params.session_id, sessionId);
            client.emit('event', { type: 'turn_started', turn_id: params.turn_id });
            // Even the read-only request receives a proposed write from the simulated model.
            void send({
              action: 'simulate', turn_id: params.turn_id, name: 'app_click',
              args: { app: 'Mock', window_id: 10, coordinate: [25, 37] }
            });
          }
        });
      };
      const control = new DesktopControl({
        account: () => 'mock', local: () => 'ready', botName: () => 'Lab', now: Date.now,
        foreground: () => ({ bot: 'simulationBot000000001', name: 'Lab', runtime, shared: true }),
        watchDirectory: (uid, publish) => watchDirectory(db, uid, () => undefined, publish),
        consent: async () => true,
        connect(_, id) {
          const viewer = { desktopOnly: true, account_uid: 'mock', device_name: 'mock', conn_id: id };
          const gateway = Object.assign(Object.create(SessionGateway.prototype), { deps: { desktop: hosts.get(id.replace(/0+$/, '')) } });
          let change!: (state: Link['state']) => void;
          let notify = (_method: string, _payload: unknown) => { };
          return {
            onNotification(fn) { notify = fn; return () => { notify = () => { }; }; },
            state: { phase: 'connecting' }, subscribe(fn) { change = fn; return () => { }; },
            start() { this.state = { phase: 'ready' }; change(this.state); },
            stop() { gateway.viewerClosed(viewer); },
            desktopRequest: (params: any) => {
              commands.push(params.action);
              return gateway.handle(viewer, 'bot.desktop', params, { notify });
            },
          };
        },
        surface: {
          confirm: async () => true, echo() { }, show: async () => ({ update() { }, close() { } }),
          async review(_, action, input, signal) {
            assert.equal(action, 'app_click');
            assert.deepEqual(JSON.parse(input), { app: 'Mock', window_id: 10, coordinate: [25, 37] });
            reviewed.push(name);
            if (name === 'laptop') await once(signal, 'abort');
            return true;
          },
        },
      });
      hosts.set(name, control);
      t.after(() => control.shutdown());
      return control;
    }
    for (const target of ['studio', 'laptop']) await host(target).execute({ action: 'grant', bot: 'simulationBot000000001', id: 'local' });
    const local = host('local');
    const uiHost = new BotsUi({
      service: { assertAvailable() { } }, desktop: (c: unknown) => local.execute(c),
      watchDesktop: local.subscribe.bind(local)
    } as any);
    // Run the real renderer sender checks and window teardown with a simulated IPC bus.
    const registered = new Map<string, (event: any, ...args: any[]) => unknown>();
    const bus = { handle: (name: string, handler: any) => registered.set(name, handler), removeHandler: (name: string) => registered.delete(name) };
    const hostController = new HostController(new SettingsStore(directory), { registerIpc() { }, registerWindow() { } } as any,
      new DiagnosticBuffer(), undefined, bus as any);
    const frame = { url: 'http://127.0.0.1:4242' };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame, isDestroyed: () => false,
      send(channel: string, { id, view }: any) {
        if (channel === CH_BOT_DESKTOP_CHANGED && ui.exitCode === null && ui.stdin.writable)
          ui.stdin.write(JSON.stringify({ token: id, view }) + '\n');
      },
    });
    hostController.attachBots(uiHost);
    hostController.registerWindow(sender as any, frame.url);
    hostController.registerIpc();
    t.after(() => hostController.dispose());
    const dispatch = (channel: string, ...args: unknown[]) => registered.get(channel)!({ sender, senderFrame: frame }, ...args);
    assert.throws(() => registered.get(CH_BOT_DESKTOP_CHANGED)!({ sender, senderFrame: { url: frame.url } }, 1, 'simulationBot000000001', true), /unauthorized/);
    await build({
      entryPoints: ['test/fixtures/bot-desktop-main.tsx'], bundle: true, jsx: 'automatic', platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' }, outfile: join(directory, 'ui.js')
    });
    writeFileSync(join(directory, 'fixture.html'), '<!doctype html><meta charset="utf-8"><style>body {font:14px system-ui}</style><link rel="stylesheet" href="ui.css"><div id="root"></div><script src="ui.js"></script>');
    writeFileSync(join(directory, 'mock.cjs'), `const {ipcRenderer,contextBridge}=require('electron');
      let index=0;
      contextBridge.exposeInMainWorld('lab',{
        desktop:c=>ipcRenderer.invoke('simulation',c),
        watchDesktop:(bot,directory,next)=>{
          const token=++index, handler=(_,data)=>{if(data.token===token)next(data.view)};
          ipcRenderer.on('state',handler);
          ipcRenderer.invoke('simulation',{action:'watch',bot,directory,token});
          return ()=>{ipcRenderer.removeListener('state',handler);ipcRenderer.invoke('simulation',{action:'off',token})}
        }
      });`);
    const ui = spawn(electron as unknown as string, [...electronTestSwitches, resolve('test/fixtures/bot-desktop-electron.mjs')], {
      env: { HOME: directory, LINGXI_DESKTOP_SNAPSHOT: process.env.LINGXI_DESKTOP_SNAPSHOT, PATH: process.env.PATH, TMPDIR: directory, LINGXI_DESKTOP_SIM: directory, LANG: 'en_US.UTF-8' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    t.after(() => { if (ui.exitCode === null) ui.kill('SIGKILL'); });
    let passed = false;
    createInterface({ input: ui.stdout }).on('line', line => {
      if (line === 'PASS') {
        // The simulation has no more requests. Release Electron's pending
        // readline before waiting for the child to exit.
        passed = true;
        ui.stdin.end();
        return;
      }
      if (!line.startsWith('SIM ')) return;
      const { id, command } = JSON.parse(line.slice(4));
      commands.push(command.action);
      if (command.action === 'watch' || command.action === 'off') {
        dispatch(CH_BOT_DESKTOP_CHANGED, command.token, command.bot, command.directory);
        ui.stdin.write(JSON.stringify({ id, value: true }) + '\n');
        return;
      }
      void Promise.resolve(dispatch(CH_BOT_DESKTOP, command)).then(value => ui.stdin.write(JSON.stringify({ id, value }) + '\n'),
        error => ui.stdin.write(JSON.stringify({ id, error: String(error) }) + '\n'));
    });
    const [code] = await once(ui, 'exit');
    sender.emit('render-process-gone');
    assert.equal(commands.filter(c => c === 'capabilities').length, 3); // one per bridge, even with two local runs
    assert.equal(failures.length, 8);
    assert.equal(db.listenerCount, 0);
    assert.equal(code, 0);
    assert.equal(commands.filter(c => ['status', 'poll', 'list'].includes(c)).length, 0);
    assert.ok(commands.includes('subscribe') && commands.includes('watch'));
    assert.equal(passed, true);
    assert.deepEqual(reviewed, ['studio', 'laptop']);
    assert.deepEqual(effects, ['studio/app_click']);
  });
