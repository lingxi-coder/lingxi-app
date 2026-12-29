// Two Chromium renderers: real Web control and DesktopRoomMedia over a
// simulated IPC invocation. Test-only loopback TLS, no real device access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { createServer as tls } from 'node:tls';
import { connect } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { dispose } from '@livekit/rtc-node';
import { chromium, chrome, electron, buildSync } from './environment.mjs';
import { installTeamBridge } from '../../src/teamBridge.ts';
import { createServer as localHttp } from 'node:http';
import { peer } from './peers.mjs';
import { DesktopRoomMedia } from '../../../electron/src/main/teams/roomMedia.ts';

assert.equal(process.env.LINGXI_TEST_LIVEKIT, '1');
const { WebSocket, WebSocketServer } = createRequire(
  new URL('../../../../packages/bridge-client/package.json', import.meta.url),
)('ws');
const dir = mkdtempSync(join(tmpdir(), 'livekit-'));
let keys;
try {
  execFileSync(
    process.env.ROOM_OPENSSL,
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      join(dir, 'key'),
      '-out',
      join(dir, 'cert'),
    ],
    { stdio: 'ignore' },
  );
  keys = { key: readFileSync(join(dir, 'key')), cert: readFileSync(join(dir, 'cert')) };
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const pin = createHash('sha256')
  .update(new X509Certificate(keys.cert).publicKey.export({ type: 'spki', format: 'der' }))
  .digest('base64');
const impairment = process.argv.includes('--weak') ? await (await import('./impair.mjs')).impairment() : undefined;
const code = buildSync({
  absWorkingDir: electron,
  platform: 'browser',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  bundle: true,
  target: 'chrome125',
  write: false,
  nodePaths: [join(electron, 'node_modules')],
  stdin: {
    resolveDir: electron,
    contents: `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {TeamCallButton} from '../../packages/teams/TeamCallButton.tsx';
  import {TeamCall} from '../../packages/teams/team-call.ts';
  import {LocalParticipant, RoomEvent} from 'livekit-client';
  // Simulate the SDK replacing its local permission snapshot during a
  // reconnect, without emitting a second ParticipantPermissionsChanged.
  window.reconnectWithoutGrant = () => {
    const room = window.call.room;
    const participant = room.localParticipant;
    const own = Object.getOwnPropertyDescriptor(participant, 'permissions');
    room.emit(RoomEvent.Reconnecting);
    const waiting = window.phase;
    Object.defineProperty(participant, 'permissions', { configurable: true, value: undefined });
    try {
      room.emit(RoomEvent.Reconnected);
      return [waiting, window.phase];
    } finally {
      if (own) Object.defineProperty(participant, 'permissions', own);
      else delete participant.permissions;
    }
  };
  // Hold the actual SFU grant on this synthetic participant, without
  // delaying the independent Teams control socket or changing any rights.
  window.holdGrant = () => {
    const apply = LocalParticipant.prototype.setPermissions;
    LocalParticipant.prototype.setPermissions = function(permissions) {
      if (!permissions?.canPublish) return apply.call(this, permissions);
      window.releaseGrant = () => {
        LocalParticipant.prototype.setPermissions = apply;
        apply.call(this, permissions);
      };
      return false;
    };
  };
  import {desktopRoomSocket} from './src/renderer/bridge/roomMedia.ts';
  const pcs = new Set();
  const RTC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends RTC {
    constructor(...args) {super(...args);pcs.add(this)}
    addIceCandidate(c){
      if(!c||!window.relay)return super.addIceCandidate(c);
      const init=c.toJSON?.()??{...c};
      init.candidate=init.candidate.replaceAll("127.0.0.1 38962 ","127.0.0.1 "+window.relay+" ");
      return super.addIceCandidate(init);
    }
    setRemoteDescription(d){
      if(!window.relay)return super.setRemoteDescription(d);
      return super.setRemoteDescription({type:d.type,sdp:d.sdp.replaceAll("127.0.0.1 38962 ","127.0.0.1 "+window.relay+" ")});
    }
  };
  window.stats=async()=>{
    const out={received:0,lost:0,energy:0,concealed:0,audible:0};
    for(const pc of pcs){
      if(pc.connectionState==='closed')continue;
      for(const r of (await pc.getStats()).values()){
        if(r.type!=='inbound-rtp'||r.kind!=='audio')continue;
        out.received+=r.packetsReceived??0;
        out.lost+=r.packetsLost??0;
        out.energy+=r.totalAudioEnergy??0;
        if(r.totalAudioEnergy>0.01 && r.packetsReceived>12)out.audible++;
        out.concealed+=r.concealedSamples??0;
      }
    }
    return {...out,...window.check()};
  };
  const devices=[];
  const sounds=[];
  let playing=0;
  const play=HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play=function(){if(this.srcObject)playing++;return play.call(this)};
  navigator.mediaDevices.getUserMedia=async()=>{
    const ctx=new AudioContext(),out=ctx.createMediaStreamDestination(),osc=ctx.createOscillator();
    osc.connect(out);osc.start();await ctx.resume();
    sounds.push(ctx);
    devices.push(...out.stream.getAudioTracks());
    return out.stream;
  };
  window.runUI=async(grant)=>{
    const api=window.lingxi?.teams;
    window.check=()=>({playing,tracks:devices.map(d=>d.readyState),phase:document.querySelector('dialog header [role=status]')?.textContent});
    const el=document.createElement('div');document.body.appendChild(el);
    const root=createRoot(el);
    root.render(React.createElement(TeamCallButton,{scope:{teamId:'local',conversationId:'simulated'},locale:'en',title:'LiveKit',api:{
      roomSocket:api?handle=>desktopRoomSocket(api,'Desktop',handle):undefined,
      teamVoice:request=>api?api.teamVoice('Desktop',request):Promise.resolve(request.action==='capabilities'?{rooms:true}:grant)
    }}));
    const until=async(fn,reason)=>{
      const end=performance.now()+(reason==="four in room"?30000:9000);
      while(performance.now()<end){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,60));}
      throw Error('UI timeout '+reason+' '+window.check().phase);
    };
    const press=async(text)=>(await until(()=>[...el.querySelectorAll('button')].find(b=>b.textContent===text),text)).click();
    await press('teams_room_title');
    await press('teams_room_join');
    await until(()=>window.check().phase==='teams_speech_listening','connect');
    if(grant)window.waitingForDesktop=true;
    await until(()=>el.querySelectorAll('.tw-voice-members span').length===4,'four in room');
    const stats=await until(async()=>{const s=await window.stats();return s.audible>=3 && s;},'audio');
    if(grant)await new Promise(r=>window.finishWeb=r);
    else await new Promise(r=>setTimeout(r,1200));
    await press('teams_speech_mute');
    await until(()=>window.check().phase==='teams_speech_muted','mute');
    await press('teams_speech_unmute');
    await until(()=>window.check().phase==='teams_speech_listening','resume');
    await press('teams_speech_hangup');
    await until(()=>window.check().phase==='teams_speech_ended','hangup');
    const info={...stats,...window.check()};
    root.unmount();
    return info;
  };
  window.start=(ticket,desktop)=>{
    let forward;
    const api={onRoomFrame:cb=>{forward=cb;return ()=>{forward=undefined}},roomMedia:(uid,cmd)=>window.ipcSend(cmd)};
    window.dispatch=event=>forward?.(event);
    window.call=new TeamCall(view=>window.phase=view.phase,desktop?handle=>desktopRoomSocket(api,'Desktop',handle):undefined);
    window.check=()=>({playing,tracks:devices.map(d=>d.readyState),phase:window.phase});
    return window.call.start(async()=>ticket);
  };
 `,
  },
}).outputFiles[0].contents;
const sockets = new Set();
const proxy = tls(keys, (client) => {
  const target = connect(38960, '127.0.0.1');
  for (const s of [target, client]) {
    sockets.add(s);
    s.on('error', () => s.destroy());
    s.on('close', () => {
      sockets.delete(s);
      target.destroy();
      client.destroy();
    });
  }
  client.pipe(target).pipe(client);
});
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const mediaPort = await listen(proxy);
const server = createServer(keys, (req, res) => {
  if (req.url === '/bundle.js') {
    res.setHeader('Content-Type', 'application/javascript');
    res.end(code);
  } else {
    res.setHeader('Content-Type', 'text/html');
    res.end('<script src="/bundle.js"></script>');
  }
});
const port = await listen(server),
  url = 'wss://127.0.0.1:' + port + '/voice';
const ws = new WebSocketServer({ server, path: '/voice' });
const tickets = new Map(),
  errors = [];
// Use the real admission, SID, consent and release state machines. Only
// the account directory, reservations and bot data are local fixtures.
const active = new Set(),
  control = localHttp(),
  peers = [];
const webOrigin = 'https://127.0.0.1:' + port;
const stopBridge = installTeamBridge(control, {
  path: '/voice',
  livekit: { url: 'ws://127.0.0.1:38960', key: 'devkey', secret: 'secret' },
  origins: [webOrigin, ...['desktop', 'ios', 'android'].map((name) => 'https://' + name + '.lingxi.invalid')],
  async redeem(ticket) {
    const uid = tickets.get(ticket);
    if (!uid || !tickets.delete(ticket)) throw Error('invalid test grant');
    return { uid, device: uid, displayName: uid, generation: 1, teamId: 'demo', conversationId: 'local' };
  },
  async reserve({ uid }) {
    assert(!active.has(uid));
    active.add(uid);
    return async () => {
      active.delete(uid);
    };
  },
  async watch() {
    return {
      host: { current: (m) => active.has(m.uid), participant: (uid) => active.has(uid), bots: () => [] },
      close() {},
    };
  },
});
const controlAddress = 'ws://127.0.0.1:' + (await listen(control)) + '/voice';
// Pin the ephemeral test certificate on browser-facing sockets. Only the
// SFU URL changes at the loopback TLS terminator. Never log the grant.
ws.on('connection', (client, request) => {
  const service = new WebSocket(controlAddress, { origin: request.headers.origin });
  const close = (socket) => () => {
    if (socket.readyState < 2) socket.close();
  };
  client.pause();
  service.on('open', () => client.resume());
  for (const [from, to] of [
    [service, client],
    [client, service],
  ]) {
    from.on('close', close(to));
    from.on('error', close(to));
    from.on('message', (raw, binary) => {
      if (binary || to.readyState !== 1) return from.terminate();
      const data = JSON.parse(raw.toString());
      if (from === service && data.type === 'active') {
        assert.equal(data.livekit.url, 'ws://127.0.0.1:38960');
        data.livekit.url = 'wss://127.0.0.1:' + mediaPort;
      }
      to.send(JSON.stringify(data));
    });
  }
});
const main = new DesktopRoomMedia(
  (address) => new WebSocket(address, { ca: keys.cert, origin: 'https://desktop.lingxi.invalid' }),
);
const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: [
    '--disable-background-networking',
    '--disable-sync',
    '--disable-extensions',
    '--mute-audio',
    '--use-fake-device-for-media-stream',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-proxy-server',
    '--ignore-certificate-errors-spki-list=' + pin,
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const pages = [];
try {
  const packaged = process.argv.includes('--electron');
  if (packaged) {
    assert(!impairment, 'run each fixture separately');
    for (const os of ['iOS', 'Android']) peers.push(await peer(os, WebSocket, controlAddress, tickets, errors));
  }
  for (const name of packaged ? ['Web'] : ['Web', 'Desktop']) {
    const desktop = name === 'Desktop';
    const p = await browser.newPage();
    pages.push(p);
    p.on('pageerror', (e) => errors.push(e.name));
    await p.goto('https://127.0.0.1:' + port + '/');
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(ticket, name);
    const data = desktop ? main.issue(1, name, { ticket, url }, () => true) : { ticket, url };
    if (desktop)
      await p.exposeFunction('ipcSend', (cmd) =>
        main.handle(1, name, cmd, (ev) => void p.evaluate((e) => window.dispatch(e), ev).catch(() => {})),
      );
    if (!desktop && impairment) await p.evaluate((port) => (window.relay = port), impairment.port);
    if (packaged) {
      await p.evaluate((grant) => {
        window.webUI = window.runUI(grant);
      }, data);
      await p.waitForFunction(() => !!window.waitingForDesktop, null, { timeout: 13000 });
      continue;
    }
    if (!desktop) await p.evaluate(() => window.holdGrant());
    await p.evaluate((args) => window.start(...args), [data, desktop]);
    if (!desktop) {
      await p.waitForFunction(() => window.call.enabled && window.releaseGrant, null, { timeout: 12000 });
      const held = await p.evaluate(() => window.check());
      assert.equal(held.phase, 'connecting');
      assert.deepEqual(held.tracks, [], 'no capture before the local LiveKit publish grant');
      await p.evaluate(() => window.releaseGrant());
      console.log('LIVEKIT_CONTROL_BEFORE_MEDIA_GRANT');
    }
    await p.waitForFunction(() => ['listening', 'ended', 'unconfirmed'].includes(window.phase), null, {
      timeout: 18000,
    });
    assert.equal(await p.evaluate(() => window.phase), 'listening', name + ' ' + errors);
  }
  if (packaged) {
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(ticket, 'Desktop');
    const { runDesktop } = await import('./desktop.mjs');
    await runDesktop({ url, ticket, pin, cert: keys.cert });
    assert(!tickets.has(ticket));
    await pages[0].waitForFunction(() => !!window.finishWeb, null, { timeout: 2200 });
    const web = await pages[0].evaluate(() => {
      window.finishWeb();
      return window.webUI;
    });
    assert(web.tracks.length && web.tracks.every((v) => v === 'ended') && web.audible >= 3);
    console.log('LIVEKIT_ELECTRON_IPC_AND_CANCEL_OK', JSON.stringify(web));
    pages.length = 0;
  }
  for (const p of pages) {
    await p.waitForFunction(() => window.check().playing >= 2, null, { timeout: 8000 });
    await p.evaluate(() => call.mute(true));
    await p.waitForFunction(() => window.phase === 'muted');
    await p.evaluate(() => call.mute(false));
    await p.waitForFunction(() => window.phase === 'listening');
  }
  if (impairment) {
    const p = pages[0],
      network = (loss) => impairment.setLoss(loss);
    const sample = () => p.evaluate(() => window.stats());
    const audible = async (prev) => {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        const now = await sample();
        if (now.phase === 'listening' && now.energy > prev.energy + 0.008 && now.received > prev.received + 6)
          return now;
        await p.waitForTimeout(25);
      }
      assert.fail('no decoded audio after network recovery');
    };
    await audible({ energy: 0, received: 0 });
    const baseline = await sample(),
      recoveries = [];
    let last = baseline;
    for (let i = 0; i < 3; i++) {
      await network(8);
      await p.waitForTimeout(18000);
      const weak = await sample();
      console.log('WEAK', JSON.stringify(weak));
      assert(
        weak.energy > last.energy && weak.received > last.received && weak.lost > last.lost,
        'no actual loss under degraded conditions',
      );
      await network(100);
      await p.waitForTimeout(1800);
      const cut = await sample();
      await p.waitForTimeout(900);
      const frozen = await sample();
      assert.equal(frozen.received, cut.received, 'blackout was ineffective');
      const start = performance.now();
      await network(0);
      const again = await audible(frozen);
      recoveries.push(Math.round(performance.now() - start));
      await audible(again);
      await p.waitForTimeout(2200);
      last = await sample();
      assert.deepEqual(last.tracks, baseline.tracks);
    }
    console.log('LIVEKIT_WEAK', JSON.stringify({ baseline, last, recoveries, relay: impairment.stats() }));
  }
  for (const p of pages) {
    if (impairment) await p.evaluate(() => call.stop());
    else assert.deepEqual(await p.evaluate(() => window.reconnectWithoutGrant()), ['connecting', 'stopping']);
    await p.waitForFunction(() => window.phase === 'ended', null, { timeout: 9000 });
    const info = await p.evaluate(() => {
      call.receive({ type: 'unconfirmed' });
      return window.check();
    });
    assert.equal(info.phase, 'ended', 'a late timeout must not replace the signed release');
    assert(info.tracks.length && info.tracks.every((v) => v === 'ended'));
    console.log('LiveKit renderer', info);
  }
  assert.deepEqual(errors, []);
} finally {
  impairment?.close();
  main.clear();
  await browser.close();
  const closed = await Promise.allSettled(peers.map((stop) => stop()));
  try {
    await stopBridge();
  } finally {
    control.close();
    for (const s of sockets) s.destroy();
    ws.close();
    server.close();
    proxy.close();
    keys.key.fill(0);
    await dispose();
  }
  assert(closed.every((r) => r.status === 'fulfilled'));
  assert.equal(active.size, 0);
}
