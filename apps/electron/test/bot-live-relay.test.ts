import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { BotLiveRelay, botVoiceGuard, type LiveEndpoint, type LiveRoute } from '../src/main/audio/botLiveRelay';
import { CaptureCleanupRequired } from '../../../packages/teams/call-microphone';
import { LiveBotCall, type LiveState } from '../../../packages/teams/live-voice';

test('a Bot voice offer is bound to the original revision and voice snapshot', () => {
  const saved = { revision: 2, voice: { reply: 'audio' } };
  const current = botVoiceGuard(saved);
  assert.equal(current({ revision: 2, voice: { reply: 'audio' } }), true);
  saved.voice.reply = 'text';
  assert.equal(current(saved), false);
  saved.voice.reply = 'audio';
  saved.revision++;
  assert.equal(current(saved), false);
});

type Body = Record<string, unknown>;
const stopped = {captureClosed:true, playbackClosed:true};
function fixture(authorize: ConstructorParameters<typeof BotLiveRelay>[1] = async () => true) {
  let clock = 0;
  let valid = true;
  let notify = (_:string) => {};
  let operationId = '';
  const input: Body[] = [];
  const log: string[] = [];
  const route: LiveRoute = {
    target: { sessionId:'chat', botId:'bot', botRevision:2, profileId:'profile', accountScope:'acct', model:'voice', revision:1 },
    current: () => valid,
    start(id) { operationId=id; log.push('model.start'); },
    runtime: {
      sessionId:'chat', realtimeAudioSupported:true,
      onRealtimeAudioEvent(handler) { notify = handler; return () => { notify = () => {}; }; },
      realtimeAudioInput(json) { input.push(JSON.parse(json)); },
      startRealtimeAudio() { throw Error('use route'); }, stopRealtimeAudio() { log.push('model.stop'); },
    }
  };
  const relay = new BotLiveRelay(async () => route, authorize, () => clock);
  const event = (body:Body) => notify(JSON.stringify({operationId,sessionId:'chat',...body}));
  const ready = (fields:Body={}) => event({type:'session_ready',model:'voice',requestedProfileId:'profile',profileId:'execution',accountScope:'acct',
    isolated:false,continuousAudio:false,inputFormat:{channels:1,encoding:'pcm16',sampleRateHz:24000},...fields});
  const speak = () => event({type:'audio_delta',audioBase64:'AQA=',channels:1,encoding:'pcm16',sampleRateHz:24000,itemId:'answer'});
  function device(device:string, uid='me') {
    let listen: ((v:unknown)=>void)|undefined;
    let pcm: ((data:Int16Array)=>void)|undefined;
    let fail = false;
    let hold: Promise<void> | undefined;
    const states: LiveState[] = [];
    const events: Body[] = [];
    const commands: Body[] = [];
    const endpoint:LiveEndpoint={uid,device,connection:randomUUID(),label:device,session:'chat',current:()=>true,
      publish(event){ events.push(event); listen?.(event); }};
    const request = (command:Body) => { commands.push(command); return relay.receive(endpoint,command); };
    const ticket = randomUUID();
    const rpc = (action:string, fields:Body={}) => request({ticket,action,...fields}) as Promise<Body>;
    const client = new LiveBotCall({request, listen(fn){ listen=fn;return ()=>{listen=undefined;}; }},
      state=>states.push(state), async (_signal, feed) => {
        log.push(device+'.mic'); pcm=feed;
        return {duplex:true,mute(value){ log.push(device+'.mute.'+value); },
          async close(){ if (hold) await hold; if(fail) throw Error('not closed'); log.push(device+'.closed'); pcm=undefined; }};
      }, () => ({
        state:'running',currentTime:0, destination:{},async resume(){},
        async close(){this.state='closed'; log.push(device+'.speaker.closed');},
        createBuffer:()=>({duration:.01,getChannelData:()=>new Float32Array(1)}),
        createBufferSource:()=>({connect(){},disconnect(){},start(){ log.push(device+'.playing'); },stop(){ log.push(device+'.cut'); }}),
      } as unknown as AudioContext));
    return {client,endpoint,commands,events,rpc,hold(value:Promise<void>){hold=value;},fail(value:boolean){fail=value;}, get state(){return states.at(-1)!;},
      say(){ for(let i=0;i<4;i++) pcm?.(new Int16Array(320).fill(1000)); }};
  }
  return {relay, input, log, device, event, ready, speak, revoke(){valid=false;}, advance(ms:number){clock+=ms;}};
}

test('real clients and relay switch without overlapping capture or restarting the Agent', async () => {
  const f=fixture(), a=f.device('Desktop'), b=f.device('iOS');
  await a.client.start((await a.client.probe())!);
  assert.deepEqual(f.log,['model.start']);
  f.ready(); await setImmediate();
  a.say(); await setImmediate();
  assert.equal(Buffer.from(f.input[0]!.audioBase64 as string,'base64').length,3840);
  f.speak();
  assert.equal(a.state.phase,'speaking');
  a.say(); await setImmediate();
  assert.ok(f.log.includes('Desktop.cut'));
  assert.ok(f.input.some(m=>m.type==='interrupt'));
  a.client.mute(true);
  const first=f.input.length;
  a.say(); assert.equal(f.input.length,first);
  const offer=(await b.client.probe())!;
  assert.equal(offer.from,'Desktop');
  await b.client.start(offer);
  assert.equal(a.state.offer?.device,'iOS');
  assert.ok(!f.log.includes('iOS.mic'));
  await a.client.stop(undefined,a.state.offer!.request);
  await setImmediate();
  assert.equal(a.state.phase,'ended');
  assert.equal(b.state.muted,true);
  assert.ok(f.log.indexOf('Desktop.closed') < f.log.indexOf('iOS.mic'));
  assert.ok(f.log.indexOf('Desktop.speaker.closed') < f.log.indexOf('iOS.mic'));
  b.client.mute(false); b.say();
  f.speak(); assert.equal(b.state.phase,'speaking');
  assert.equal(f.log.filter(v=>v==='model.start').length,1);
  f.revoke(); f.speak(); await setImmediate();
  assert.equal(b.state.phase,'ended');
  assert.equal(f.relay.active,false);
  assert.equal(f.log.filter(v=>v==='model.stop').length,1);
});
test('an open error with an unclosed input cannot acknowledge end', async () => {
  const f=fixture(), device=f.device('Web');
  let blocked=true;
  let listener: (packet:unknown)=>void = ()=>{};
  const states:LiveState[]=[];
  const endpoint={...device.endpoint,publish(event:Body){listener(event);}};
  const sent:Body[]=[];
  const call=new LiveBotCall({
    request(msg) { sent.push(msg);return f.relay.receive(endpoint,msg); },
    listen(fn) { listener=fn;return ()=>{listener=()=>{};}; }
  },state=>states.push(state),async()=>{
    throw new CaptureCleanupRequired(async()=>{if(blocked)throw Error('track still live');});
  },()=>({state:'closed',async resume(){}} as unknown as AudioContext));
  await call.start((await call.probe())!); f.ready();await setImmediate();
  assert.equal(states.at(-1)?.phase,'unconfirmed');
  assert.equal(f.relay.active,true);
  assert.ok(!sent.some(m=>m.action==='end'));
  blocked=false;await call.stop();
  assert.equal(f.relay.active,false);
  assert.equal(states.at(-1)?.phase,'ended');
});

test('failed media stop cannot transfer and is not reported as success',async()=>{
  const f=fixture(), a=f.device('Android'), b=f.device('Web');
  await a.client.start((await a.client.probe())!);f.ready();await setImmediate();
  await b.client.start((await b.client.probe())!);
  a.fail(true);await a.client.stop(undefined,a.state.offer!.request);
  assert.equal(a.state.phase,'unconfirmed');
  assert.ok(!a.commands.some(v=>v.action==='release'));
  assert.ok(!f.log.includes('Web.mic'));
  a.fail(false); await a.client.stop();await setImmediate();
  assert.equal(a.state.phase,'ended');
  assert.equal(f.relay.active,false);
  assert.ok(!f.log.includes('Web.mic'));
});
test('approval cannot reopen an ended or detached call',async()=>{
  for (const close of ['end','detach']) {
    let approve!:(allowed:boolean)=>void;
    let pending: AbortSignal | undefined;
    const f=fixture((_endpoint, _target, signal)=>new Promise(resolve=>{pending=signal;approve=resolve;})), a=f.device('a');
    const start=a.rpc('start',{stamp:(await a.rpc('probe')).stamp});
    if(close==='end') await a.rpc('end',stopped); else f.relay.close(a.endpoint.connection);
    assert.equal(pending?.aborted,true);
    approve(true);await assert.rejects(start);
    assert.deepEqual(f.log,[]);assert.equal(f.relay.active,false);
  }
});
test('binds the route, validates PCM, rejects replay and requires the owner to confirm handoff',async()=>{
  const f=fixture(), a=f.device('a'), b=f.device('b'), other=f.device('c','other');
  const stamp=(await a.rpc('probe')).stamp;
  await assert.rejects(b.rpc('start',{stamp}));
  await a.rpc('start',{stamp}); f.ready();
  await assert.rejects(other.rpc('probe'));
  const data={epoch:1,seq:0,pcm:'AQA='};
  await assert.rejects(a.rpc('input',{...data,pcm:'AA=='}));
  await assert.rejects(a.rpc('input',{...data,target:'stranger'}));
  await a.rpc('input',data); await assert.rejects(a.rpc('input',data));
  await b.rpc('take',{stamp:(await b.rpc('probe')).stamp});
  const request=a.events.at(-1)!.request;
  await assert.rejects(b.rpc('release',{...stopped,request}));
  await assert.rejects(a.rpc('release',{...stopped,request,playbackClosed:false}));
  assert.equal(b.events.length,0);
  await a.rpc('release',{...stopped,request});
  await assert.rejects(a.rpc('input',{...data,seq:1}));
  await assert.rejects(b.rpc('input',data));
  await b.rpc('input',{...data,epoch:2});
  await b.rpc('end',stopped);
});
test('a timed out applicant can acknowledge teardown and try again while the owner keeps talking',async(t)=>{
  t.mock.timers.enable({apis:['setInterval']});
  const f=fixture(), a=f.device('owner'), b=f.device('next');
  await a.rpc('start',{stamp:(await a.rpc('probe')).stamp}); f.ready();
  await b.rpc('take',{stamp:(await b.rpc('probe')).stamp});
  f.advance(11000); await a.rpc('beat'); f.advance(9500);
  t.mock.timers.tick(1000);
  assert.equal(b.events.at(-1)?.type,'closed');
  await assert.rejects(b.rpc('end',{...stopped,ticket:randomUUID()}));
  await assert.rejects(b.rpc('end',{...stopped,playbackClosed:false}));
  assert.deepEqual(await b.rpc('end',stopped),{closed:true});
  assert.equal((await a.rpc('beat')).ok,true);
  assert.ok((await b.rpc('probe')).from);
  await a.rpc('end',stopped);
});

test('lease expiry freezes the seat until explicit close and ignores late packets',async()=>{
  const f=fixture(), a=f.device('a'), b=f.device('b');
  await a.rpc('start',{stamp:(await a.rpc('probe')).stamp}); f.ready(); f.advance(15001);
  await assert.rejects(a.rpc('beat'));f.speak();
  assert.ok(!a.events.some(e=>e.type==='audio'));
  await assert.rejects(b.rpc('probe'));
  await assert.rejects(a.rpc('end',{...stopped,captureClosed:false}));
  assert.equal(f.relay.active,true);
  await a.rpc('end',stopped);assert.ok((await b.rpc('probe')).stamp);
});
test('no device capture on mismatched profile, isolated mode, malformed format, or stale config',async()=>{
  for (const fields of [{requestedProfileId:'wrong'},{requestedProfileId:undefined,profileId:'profile'},{profileId:undefined},{sessionId:undefined},{accountScope:'wrong'},{model:'wrong'},{isolated:true},{continuousAudio:true},{continuousAudio:undefined},{inputFormat:{channels:2}},{inputFormat:{channels:1,encoding:'pcm16',sampleRateHz:'24000'}},{sessionId:'wrong'}]) {
    const f=fixture(), a=f.device('phone');
    await a.client.start((await a.client.probe())!); f.ready(fields); await setImmediate();
    assert.ok(!f.log.includes('phone.mic'));
    assert.equal(f.relay.active,false);
  }
  const f=fixture(),a=f.device('phone');
  const offer=await a.client.probe(); f.revoke(); await a.client.start(offer!);await setImmediate();
  assert.deepEqual(f.log,['phone.speaker.closed']);
});


test('a late microphone receipt keeps the pending handoff and repeat stop sends no end', async t => {
  const f = fixture(), a = f.device('Android'), b = f.device('Web');
  await a.client.start((await a.client.probe())!); f.ready(); await setImmediate();
  await b.client.start((await b.client.probe())!);
  const transfer = a.state.offer!.request;
  let resume!: () => void;
  a.hold(new Promise<void>(resolve => { resume = resolve; }));
  t.mock.timers.enable({apis:['setTimeout']});
  try {
    const stopping = a.client.stop(undefined, transfer);
    await setImmediate();
    t.mock.timers.tick(6500); await stopping;
    assert.equal(a.state.phase, 'unconfirmed');
    await a.client.stop();
    resume(); await setImmediate(); await setImmediate();
    assert.equal(a.state.phase, 'ended');
    assert.deepEqual(a.commands.filter(c => c.action === 'release' || c.action === 'end').map(c => [c.action,c.request]),
      [['release',transfer]]);
    assert.equal(f.log.filter(line => line === 'Android.closed').length, 1);
  } finally { t.mock.timers.reset(); resume(); await b.client.stop(); }
});

test('a failed provider turn never sends done and exposes only the current safe account reason during teardown', async () => {
  for (const type of ['error', 'turn_completed']) {
    const f = fixture(), phone = f.device('Desktop');
    await phone.client.start((await phone.client.probe())!);
    f.ready(); await setImmediate();
    let close!: () => void;
    phone.hold(new Promise<void>(resolve => { close = resolve; }));
    const failure = { type, status: 'failed', reasonCode: 'quota_exhausted', message: 'private provider text' };
    f.event({ ...failure, operationId: 'late' });
    assert.equal(phone.state.phase, 'listening');
    f.event(failure);
    assert.equal(phone.state.phase, 'stopping');
    assert.equal(phone.state.accountIssue, 'quota_exhausted');
    assert.equal(phone.events.some(e => e.type === 'done'), false);
    assert.doesNotMatch(JSON.stringify(phone.events), /private provider text/);
    close(); await setImmediate();
    assert.equal(phone.state.phase, 'ended');
    assert.equal(phone.state.accountIssue, 'quota_exhausted');
    assert.equal(f.relay.active, false);
  }
});
