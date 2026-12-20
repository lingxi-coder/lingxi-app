import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient } from '@lingxi/bridge-client';
import { SessionRuntime } from '../src/main/bridge';
import { DesktopControl, type Link } from '../src/main/bots/desktopControl';
import { SessionGateway } from '../src/main/remoteControl/sessionGateway';
import { CH_BOT_DESKTOP } from '../src/shared/botDesktop';
import { BotsUi } from '../src/main/bots/rendererIpc';
import { build } from 'esbuild';
import electron from 'electron';

// Invoke with LINGXI_DESKTOP_GATE_FIXTURE pointing to the offline Rust simulator.
// The transport is stdio. No real engine, desktop driver, identity or pairing key.
test('desktop settings → chat → two simulated targets → Rust action review → stop and revoke',
  { skip: !process.env.LINGXI_DESKTOP_GATE_FIXTURE, timeout: 50000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'desktop-sim-'));
    const effects: string[] = [];
    const reviewed: string[] = [];
    const hosts = new Map<string, DesktopControl>();
    t.after(() => rmSync(directory, { recursive:true, force:true }));
    function host(name: string) {
      const child = spawn(process.env.LINGXI_DESKTOP_GATE_FIXTURE!, [], { stdio:['pipe','pipe','inherit'] });
      t.after(() => { child.stdin.end(); });
      const client = new BridgeClient();
      const sessionId = 'simulation-' + name;
      const runtime = new SessionRuntime({ sessionId, projectPath:directory,
        launchConfig:() => ({ workspace:directory, sessionId, trusted:true }) });
      const bridge = runtime as any;
      Object.assign(bridge, { activeWorkspace:directory, state:{ status:'connected' } });
      bridge.wireClient(client,bridge.generation);
      const replies: Array<(result:unknown) => void> = [];
      const send = (params:object) => new Promise(resolve => {
        replies.push(resolve);
        child.stdin.write(JSON.stringify(params) + '\n');
      });
      let ended = false;
      const end = async (id:number, cancelled:boolean) => {
        if (ended) return;
        ended = true;
        await send({ action:'end',turn_id:id });
        client.emit('event',{type:'turn_ended', outcome:{type:cancelled?'cancelled':'completed'},
          cost:{total_usd:0, input_tokens:1, output_tokens:1, api_calls:1, formatted:'', by_account:[]}});
      };
      createInterface({ input:child.stdout }).on('line', line => {
        const result = JSON.parse(line);
        if (!result.effect) return replies.shift()!(result.result);
        if (result.allowed) {
          effects.push(name + '/' + result.effect);
          void end(result.turn_id,false);
        }
      });
      (client as any).sendFrame = ({ payload:{ method, id, params } }:any) => {
        if (method === 'cancel') return void end(params.turn_id,true);
        assert.equal(method,'desktop_assistance');
        void send(params).then(result => {
          (client as any).onMessage(JSON.stringify({ type:'response',payload:{ id,result } }));
          if (params.action === 'start') {
            ended = false;
            assert.equal(params.session_id,sessionId);
            client.emit('event',{type:'turn_started',turn_id:params.turn_id});
            // Even the read-only request receives a proposed write from the simulated model.
            void send({ action:'simulate',turn_id:params.turn_id, name:'app_click',
              args:{ app:'Mock',window_id:10,coordinate:[25,37] } });
          }
        });
      };
      const control = new DesktopControl({
        account:() => 'mock', local:() => 'ready', botName:() => 'Lab', now: Date.now,
        foreground:() => ({ bot:'simulationBot000000001',name:'Lab',runtime,shared:true }),
        discover:async () => ['Studio','Laptop'].map(name => ({ id:name.toLowerCase(),name,status:'ready' as const,allowed:false })),
        consent:async () => true,
        connect(_,id) {
          const viewer = { desktopOnly:true, account_uid:'mock', device_name:'mock',conn_id:id };
          const gateway = Object.assign(Object.create(SessionGateway.prototype), { deps:{desktop:hosts.get(id)} });
          let change!: (state:Link['state']) => void;
          return {
            state:{phase:'connecting'}, subscribe(fn) { change = fn; return () => {}; },
            start() { this.state = {phase:'ready'}; change(this.state); },
            stop() { gateway.viewerClosed(viewer); },
            desktopRequest:params => gateway.handle(viewer,'bot.desktop',params,{}),
          };
        },
        surface: {
          confirm:async () => true, echo() {}, show:async () => ({update(){},close(){}}),
          async review(_,action,input,signal) {
            assert.equal(action,'app_click');
            assert.deepEqual(JSON.parse(input),{app:'Mock',window_id:10,coordinate:[25,37]});
            reviewed.push(name);
            if (name === 'laptop') await once(signal,'abort');
            return true;
          },
        },
      });
      hosts.set(name,control);
      const timer = setInterval(() => control.tick(),100);
      t.after(() => { clearInterval(timer); control.shutdown(); });
      return control;
    }
    for (const target of ['studio','laptop']) await host(target).execute({action:'grant',bot:'simulationBot000000001',id:'local'});
    const local = host('local');
    const ipc = new BotsUi({service:{assertAvailable(){}},desktop:(c:unknown) => local.execute(c)} as any).handlers()[CH_BOT_DESKTOP]!;
    await build({ entryPoints:['test/fixtures/bot-desktop-main.tsx'], bundle:true, jsx:'automatic', platform:'browser',
      define:{ 'process.env.NODE_ENV':'"production"' }, outfile:join(directory,'ui.js') });
    writeFileSync(join(directory,'fixture.html'), '<!doctype html><meta charset="utf-8"><style>body {font:14px system-ui}</style><link rel="stylesheet" href="ui.css"><div id="root"></div><script src="ui.js"></script>');
    writeFileSync(join(directory,'mock.cjs'), `const {ipcRenderer,contextBridge}=require('electron'); contextBridge.exposeInMainWorld('lab',{desktop:c=>ipcRenderer.invoke('simulation',c)});`);
    const ui = spawn(electron as unknown as string,[resolve('test/fixtures/bot-desktop-electron.mjs')],{
      env:{ HOME:directory, LINGXI_DESKTOP_SNAPSHOT:process.env.LINGXI_DESKTOP_SNAPSHOT, PATH:process.env.PATH, TMPDIR:directory, LINGXI_DESKTOP_SIM:directory, LANG:'en_US.UTF-8' },
      stdio:['pipe','pipe','inherit'],
    });
    t.after(() => { if (ui.exitCode === null) ui.kill('SIGKILL'); });
    let passed = false;
    createInterface({input:ui.stdout}).on('line',line => {
      if (line === 'PASS') passed = true;
      if (!line.startsWith('SIM ')) return;
      const {id,command} = JSON.parse(line.slice(4));
      if (command.action !== 'list') console.log('Mock IPC',command.action,command.id);
      void Promise.resolve(ipc(command)).then(value => ui.stdin.write(JSON.stringify({id,value})+'\n'),
        error => ui.stdin.write(JSON.stringify({id,error:String(error)})+'\n'));
    });
    const [code] = await once(ui,'exit');
    assert.equal(code,0);
    assert.equal(passed,true);
    assert.deepEqual(reviewed,['studio','laptop']);
    assert.deepEqual(effects,['studio/app_click']);
  });
