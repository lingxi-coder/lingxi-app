import assert from 'node:assert/strict';
import test from 'node:test';
import { TeamsWorkspace } from '../../../packages/teams/workspace';
import { FakeTeams, botCard, memoryStorage, team } from './support/fakeTeams';
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

test('A maintenance status expires after 90 seconds without a signal and reloads as offline', async context => {
  const start = Date.UTC(2026, 10, 16); context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  fake.bots = [botCard({ ready: false, availability: 'maintenance', onlineUntil: start + 600000, statusExpiresAt: start + 90000 })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() }); context.after(() => workspace.close()); await flush();
  assert.equal(workspace.getSnapshot().bots[0]?.availability, 'maintenance');
  const before = fake.commands.filter(command => command.action === 'listSharedBots').length;
  context.mock.timers.tick(89999); await flush(); assert.equal(fake.commands.filter(command => command.action === 'listSharedBots').length, before);
  fake.bots = [botCard({ ready: false, availability: 'offline', onlineUntil: start, statusExpiresAt: undefined })];
  context.mock.timers.tick(1); await flush();
  assert.equal(fake.commands.filter(command => command.action === 'listSharedBots').length, before + 1);
  assert.equal(workspace.getSnapshot().bots[0]?.availability, 'offline');
});

test('An expired ready projection becomes unverified during its reread and stays unverified after a network failure', async context => {
  const start = Date.UTC(2026, 10, 16); context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const fake = new FakeTeams(); fake.teams = [team('team-test')]; fake.bots = [botCard({ ready: true, availability: 'ready', onlineUntil: start + 90000, statusExpiresAt: start + 90000 })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() }); context.after(() => workspace.close()); await flush();
  let reject!: (error: Error) => void; const pending = new Promise<never>((_, fail) => { reject = fail; }), original = fake.messages;
  fake.messages = async command => command.action === 'listSharedBots' ? pending : original(command);
  context.mock.timers.tick(90000); await flush();
  assert.equal(workspace.getSnapshot().bots[0]?.availability, 'unverified'); assert.equal(workspace.getSnapshot().bots[0]?.ready, false);
  reject(new Error('SERVICE_UNAVAILABLE')); await flush(); assert.equal(workspace.getSnapshot().botsUnverified, true); assert.equal(workspace.getSnapshot().bots.length, 0);
});

test('the host lease is not a member status refresh deadline', async context => {
  const start = Date.UTC(2026, 10, 16); context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  fake.bots = [botCard({ ready: true, onlineUntil: start + 90000, statusExpiresAt: undefined })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  context.after(() => workspace.close()); await flush();
  const before = fake.commands.filter(command => command.action === 'listSharedBots').length;
  context.mock.timers.tick(90000); await flush();
  assert.equal(fake.commands.filter(command => command.action === 'listSharedBots').length, before);
});

for (const code of ['MEMBERSHIP_REQUIRED', 'STALE_MEMBERSHIP']) test(`${code} purges internal cards/examples and cancels their old expiry without disposing the workspace`, async context => {
  const start = Date.UTC(2026, 10, 16); context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const fake = new FakeTeams(); fake.teams = [team('team-test')]; fake.bots = [botCard({ ready: false, availability: 'maintenance', examples: ['Previously authorized example'], statusExpiresAt: start + 90000 })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() }); context.after(() => workspace.close()); await flush();
  assert.equal(workspace.getSnapshot().bots[0]?.examples?.[0], 'Previously authorized example'); assert.equal(workspace.getSnapshot().blockedBotIds.length, 1);
  const original = fake.messages; fake.messages = async command => { if (command.action === 'listSharedBots') throw new Error(code); return original(command); };
  context.mock.timers.tick(1000); await workspace.refreshBots(); await flush();
  assert.deepEqual(workspace.getSnapshot().bots, []); assert.deepEqual(workspace.getSnapshot().blockedBotIds, []); assert.equal(workspace.getSnapshot().botsError, code);
  const observed: ReturnType<TeamsWorkspace['getSnapshot']>[] = []; const stop = workspace.subscribe(() => observed.push(workspace.getSnapshot())); context.after(stop);
  let resolve!: (value: never) => void, reads = 0; const pending = new Promise<never>(done => { resolve = done; });
  fake.messages = async command => { if (command.action === 'listSharedBots') { reads++; return pending; } return original(command); };
  const reading = workspace.refreshBots(); await flush(); assert.equal(reads, 1);
  context.mock.timers.tick(100000); await flush();
  assert.deepEqual(workspace.getSnapshot().bots, []); assert.deepEqual(workspace.getSnapshot().blockedBotIds, []);
  assert.ok(observed.every(snapshot => snapshot.bots.length === 0), 'no intermediate snapshot restores a revoked card or its examples');
  resolve({ bots: [] } as never); await reading; await flush(); assert.equal(reads, 1, 'the rejected scope did not leave a TTL retry queued');
});

test('A transient read failure cannot resurrect discarded cards from an earlier internal cache at their old deadline', async context => {
  const start = Date.UTC(2026, 10, 16); context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  const fake = new FakeTeams(); fake.teams = [team('team-test')]; fake.bots = [botCard({ sharedBotId: 'ready-card', ready: true, availability: 'ready', examples: ['Discarded ready example'], statusExpiresAt: start + 5000 }), botCard({ sharedBotId: 'blocked-card', ready: false, availability: 'maintenance', examples: ['Retained blocked example'], statusExpiresAt: start + 90000 })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() }); context.after(() => workspace.close()); await flush();
  const original = fake.messages; fake.messages = async command => { if (command.action === 'listSharedBots') throw new Error('SERVICE_UNAVAILABLE'); return original(command); };
  await workspace.refreshBots(); assert.deepEqual(workspace.getSnapshot().bots.map(bot => bot.sharedBotId), ['blocked-card']);
  let resolve!: (value: never) => void; const pending = new Promise<never>(done => { resolve = done; }); fake.messages = async command => command.action === 'listSharedBots' ? pending : original(command);
  const reading = workspace.refreshBots(); await flush(); context.mock.timers.tick(5000); await flush();
  assert.deepEqual(workspace.getSnapshot().bots.map(bot => bot.sharedBotId), ['blocked-card']); assert.equal(JSON.stringify(workspace.getSnapshot().bots).includes('Discarded ready example'), false);
  resolve({ bots: [] } as never); await reading; await flush();
});

test('scoped Bot invalidations refresh at most 50 per call, preserve peers and remove inaccessible cards', async context => {
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  fake.bots = Array.from({ length: 100 }, (_, i) => botCard({ sharedBotId: 'shared_' + String(i).padStart(3, '0'), hostOnline: true }));
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  context.after(() => workspace.close()); await flush();
  const peer = workspace.getSnapshot().bots[99];
  fake.commands.length = 0;
  fake.signal({ bots: true, botTeam: 'team-test', botGeneration: 2, botIds: ['shared_000'] });
  await flush(); assert.equal(fake.commands.length, 0);
  fake.bots[0]!.hostOnline = false;
  fake.signal({ bots: true, botTeam: 'team-test', botGeneration: 1, botIds: ['shared_000'] });
  await flush();
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline, false);
  assert.equal(workspace.getSnapshot().bots[99], peer);
  const ids = fake.bots.slice(0, 65).map(b => b.sharedBotId);
  fake.bots.shift();
  fake.signal({ bots: true, botIds: ids });
  await flush();
  assert.deepEqual(fake.commands.flatMap(c => c.action === 'listSharedBots' ? [c.payload.sharedBotIds?.length] : []), [1, 50, 15]);
  assert.equal(workspace.getSnapshot().bots.length, 99);
});

for (const skew of [-95000, 95000]) test('Bot host deadlines tolerate wall clock skew and recover after failed expiry ' + skew, async context => {
  const serverNow = Date.UTC(2026, 10, 16);
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: serverNow + skew });
  let elapsed = 0, reads = 0;
  context.mock.method(performance, 'now', () => elapsed);
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  const original = fake.messages;
  fake.messages = async <T>(command: Parameters<typeof original>[0]) => {
    if (command.action !== 'listSharedBots') return original<T>(command);
    if (++reads === 2) throw Error('SERVICE_UNAVAILABLE');
    return { serverNow: serverNow + elapsed, bots: [botCard({ hostOnline: true, availability: 'maintenance',
      statusExpiresAt: serverNow + elapsed + 90000 })] } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  context.after(() => workspace.close()); await flush();
  const tick = async (ms: number) => { elapsed += ms; context.mock.timers.tick(ms); await flush(); };
  await tick(89999);
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline, true);
  assert.equal(reads, 1);
  await tick(1);
  assert.equal(workspace.getSnapshot().botsUnverified, true);
  await tick(1000);
  assert.equal(reads, 3);
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline, true);
  assert.equal(workspace.getSnapshot().botsUnverified, false);
  workspace.close(); await tick(100000);
  assert.equal(reads, 3);
});

test('network recovery cancels the pending Bot retry and a later authorization failure cannot restart it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500000 });
  const fake = new FakeTeams(), environment = new EventTarget();
  fake.teams = [team('team-test')]; fake.bots = [botCard({ hostOnline: true })];
  const original = fake.messages;
  let error = 'SERVICE_UNAVAILABLE', reads = 0;
  fake.messages = async command => {
    if (command.action === 'listSharedBots') {
      reads++;
      if (error) throw Error(error);
    }
    return original(command);
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment });
  t.after(() => workspace.close()); await flush();
  assert.equal(workspace.getSnapshot().botsUnverified, true);
  error = '';
  environment.dispatchEvent(new Event('online')); await flush();
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline, true);
  error = 'MEMBERSHIP_REQUIRED';
  await workspace.refreshBots();
  const before = reads;
  t.mock.timers.tick(60000); await flush();
  assert.equal(reads, before);
  assert.equal(workspace.getSnapshot().bots.length, 0);
});

test('a stalled Bot read neither holds up the next hard expiry nor survives workspace teardown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  fake.bots = [110000,112000].map((statusExpiresAt, i) => botCard({ sharedBotId: 'test-bot' + i, statusExpiresAt, hostOnline: true }));
  const read = fake.api.messages;
  let signal: AbortSignal | undefined, count = 0;
  fake.api.messages = async <T>(command: Parameters<typeof read>[0], abort?: AbortSignal) => {
    if (command.action !== 'listSharedBots' || !count++) return read<T>(command);
    signal = abort;
    return new Promise<T>((_, reject) => abort?.addEventListener('abort', () => reject(Error('CANCELLED'))));
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  t.mock.timers.tick(10000); await flush();
  assert.deepEqual(workspace.getSnapshot().bots.map(b => b.hostOnline), [undefined, true]);
  t.mock.timers.tick(2000); await flush();
  assert.deepEqual(workspace.getSnapshot().bots.map(b => b.hostOnline), [undefined, undefined]);
  assert.equal(count, 2);
  workspace.close(); await flush();
  assert.equal(signal?.aborted, true);
  assert.equal(count, 2);
});

test('unrelated updates respect the retry deadline of late cards, and authoritative absence prunes blocked IDs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  fake.bots = [botCard({ sharedBotId: 'first-bot', availability: 'maintenance', statusExpiresAt: 99999 }),
    botCard({ sharedBotId: 'other-bot', availability: 'offline' })];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  fake.bots[0] = botCard({ sharedBotId: 'first-bot', availability: 'ready', hostOnline: true });
  fake.bots.pop();
  fake.signal({ bots: true, botIds: ['other-bot'] }); await flush();
  const last = fake.commands.at(-1)!;
  assert.ok(last.action === 'listSharedBots');
  assert.deepEqual(last.payload.sharedBotIds, ['other-bot']);
  assert.deepEqual(workspace.getSnapshot().blockedBotIds, ['first-bot']);
  t.mock.timers.tick(1000); await flush();
  const retry = fake.commands.at(-1)!;
  assert.ok(retry.action === 'listSharedBots');
  assert.deepEqual(retry.payload.sharedBotIds, ['first-bot']);
  assert.deepEqual(workspace.getSnapshot().blockedBotIds, []);
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline, true);
  const calls = fake.commands.length;
  t.mock.timers.tick(2000); await flush(); assert.equal(fake.commands.length, calls);
});

test('startup shares a covered initial signal while newer snapshots and revocation still refresh', async t => {
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  let resolve!: () => void, reads = 0;
  const gate = new Promise<void>(done => { resolve = done; });
  const original = fake.messages;
  const bot = botCard({ hostOnline: true });
  fake.messages = async <T>(command: Parameters<typeof original>[0]) => {
    if (command.action !== 'listSharedBots') return original<T>(command);
    reads++; await gate;
    return { serverNow: 200, readThrough: 200, bots: [structuredClone(bot)] } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  fake.signal({ bots: true, initialBotStamp: 100 });
  resolve(); await flush(); assert.equal(reads, 1);
  const first = workspace.getSnapshot().bots;
  fake.signal({ bots: true, initialBotStamp: 150 }); await flush(); assert.equal(reads, 1);
  fake.signal({ bots: true, initialBotStamp: 201 }); await flush(); assert.equal(reads, 2);
  assert.equal(workspace.getSnapshot().bots, first);
  fake.signal({ bots: true }); await flush(); assert.equal(reads, 3);
});

test('a storm of Bot signals cannot bypass a failed read cooldown and application time is not a read watermark', async t => {
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: 100000 });
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  let reads = 0, failing = false;
  const original = fake.messages;
  fake.messages = async <T>(command: Parameters<typeof original>[0]) => {
    if (command.action !== 'listSharedBots') return original<T>(command);
    reads++;
    if (failing) throw Error('SERVICE_UNAVAILABLE');
    return { serverNow: 200, bots: [botCard({ hostOnline: true })] } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  fake.signal({ bots:true, initialBotStamp:150 }); await flush();
  assert.equal(reads, 2);
  failing = true;
  for (let i=0; i<100; i++) { fake.signal({ bots:true, botIds:['assistant-fixture'] }); await flush(); }
  assert.equal(reads, 3);
  failing = false; t.mock.timers.tick(1000); await flush();
  assert.equal(reads, 4);
  assert.equal(workspace.getSnapshot().botsUnverified, false);
  fake.signal({ bots:true, botFeedDown:true });
  assert.equal(workspace.getSnapshot().botsUnverified, true);
  fake.signal({ bots:true, botFeedDown:false, botRecovered:false }); await flush();
  assert.equal(workspace.getSnapshot().botsUnverified, false);
  const recoveredReads = reads;
  fake.signal({ bots:true, botFeedDown:false, botRecovered:false }); await flush();
  assert.equal(reads,recoveredReads);
});

test('deadline-only Bot renewals reuse the display snapshot and enforce the replacement deadline', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:100000 });
  t.mock.method(performance, 'now', () => Date.now());
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  const original = fake.messages;
  let reads = 0;
  fake.messages = async <T>(command: Parameters<typeof original>[0]) => {
    if (command.action !== 'listSharedBots') return original<T>(command);
    reads++;
    return { serverNow: Date.now(), bots:[botCard({hostOnline:true, statusExpiresAt:Date.now()+90000})] } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  const first = workspace.getSnapshot().bots;
  t.mock.timers.tick(30000); await workspace.refreshBots();
  assert.equal(workspace.getSnapshot().bots, first);
  t.mock.timers.tick(60000); await flush(); assert.equal(reads, 2);
  t.mock.timers.tick(30000); await flush(); assert.equal(reads, 3);
});

test('verified host hints patch ten known cards without reads and fall back on revision mismatch', async t => {
  const fake = new FakeTeams(); fake.teams = [team('team-test')];
  const start = Date.now(), original = fake.messages;
  let reads = 0;
  const bots = Array.from({ length: 10 }, (_, i) => botCard({ sharedBotId: 'fixture_' + i, hostOnline: true,
    dailyRemaining: 10, quotaResetsAt: start + 600000, statusExpiresAt: start + 90000 }));
  fake.messages = async <T>(command: Parameters<typeof original>[0]) => {
    if (command.action !== 'listSharedBots') return original<T>(command);
    reads++;
    return { serverNow: start, readThrough: start, bots } as T;
  };
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment: new EventTarget() });
  t.after(() => workspace.close()); await flush();
  const botIds = bots.map(bot => bot.sharedBotId);
  const botHints = botIds.map(id => ({ id, revision: 1, hostUntil: 0, readyUntil: 0, stamp: start + 1 }));
  fake.signal({ bots: true, botIds, botHints }); await flush();
  assert.equal(reads, 1);
  assert.equal(workspace.getSnapshot().bots.length, 10);
  assert.ok(workspace.getSnapshot().bots.every(bot => bot.hostOnline === false && !bot.ready));
  fake.signal({ bots: true, botIds, botHints: botHints.map(h => ({ ...h, health: 'offline' as const, stamp: start + 2, hostUntil: start + 90000 })) });
  await flush();
  assert.ok(workspace.getSnapshot().bots.every(bot => bot.hostOnline && !bot.ready));
  assert.equal(reads, 1);
  fake.signal({ bots: true, botFeedDown: true, botChannelsDown: 2 });
  assert.equal(workspace.getSnapshot().botsUnverified, false);
  assert.equal(workspace.getSnapshot().botChannelsDown, 2);
  fake.signal({ bots: true, botIds, botHints: botHints.map(h => ({ ...h, revision: 2, stamp: start + 3 })) });
  await flush(); assert.equal(reads, 2);
  fake.signal({ bots: true, botFeedDown: true, botChannelsDown: 2, botRecovered: true });
  await flush(); assert.equal(reads, 3);
  assert.equal(workspace.getSnapshot().botChannelsDown, 2);
});

test('a maintenance hint during an outstanding read keeps its health deadline without a third request', async t => {
  const fake = new FakeTeams(); fake.teams=[team('team-test')];
  const start=Date.now(), original=fake.messages, id='assistant-fixture';
  let reads=0,release!:()=>void;
  fake.messages=async <T>(cmd:Parameters<typeof original>[0])=>{
    if(cmd.action!=='listSharedBots') return original<T>(cmd);
    if(++reads===2) await new Promise<void>(resolve=>{release=resolve;});
    return {serverNow:start,readThrough:start,bots:[botCard({hostOnline:false,ready:false,availability:'offline'})]} as T;
  };
  const workspace=new TeamsWorkspace(fake.api,'alice',{storage:memoryStorage,environment:new EventTarget()});
  t.after(()=>workspace.close());await flush();
  const inflight=workspace.refreshBots();
  await flush();
  for(let i=1;i<=4;i++)fake.signal({bots:true,botIds:[id],botHints:[{id,revision:1,hostUntil:start+90000,
    readyUntil:0,stamp:start+i,health:'maintenance',healthUntil:start+60000+i}]});
  release();await inflight;await flush();
  const card=workspace.getSnapshot().bots[0]!;
  assert.equal(reads,2);assert.equal(card.availability,'maintenance');
  assert.equal(card.hostOnline,true);assert.equal(card.ready,false);
  assert.equal(card.statusExpiresAt,start+60004);
});

test('old queued hints cannot supersede the newer second page and a rename needs no third read',async t=>{
  const fake=new FakeTeams();fake.teams=[team('team-test')];
  const start=Date.now(),original=fake.messages;
  let reads=0,release!:()=>void;
  fake.messages=async<T>(cmd:Parameters<typeof original>[0])=>{
    if(cmd.action!=='listSharedBots')return original<T>(cmd);
    if(++reads===1)return {serverNow:start,readThrough:start,nextCursor:'page_one',bots:[botCard({sharedBotId:'page_one'})]} as T;
    if(reads===2)await new Promise<void>(resolve=>{release=resolve;});
    return {serverNow:start+200,readThrough:start+200,bots:[botCard({sharedBotId:'page_two',hostOnline:true,statusExpiresAt:start+90000})]} as T;
  };
  const workspace=new TeamsWorkspace(fake.api,'alice',{storage:memoryStorage,environment:new EventTarget()});
  t.after(()=>workspace.close());await flush();
  const id='page_two';
  fake.signal({bots:true,botIds:[id],botHints:[{id,revision:1,stamp:start+150,hostUntil:0,readyUntil:0}]});
  release();await flush();
  const card=()=>workspace.getSnapshot().bots.find(b=>b.sharedBotId===id)!;
  assert.equal(card().hostOnline,true);assert.equal(card().statusExpiresAt,start+90000);
  fake.signal({bots:true,botIds:[id],botHints:[{id,revision:1,stamp:start+300,hostUntil:0,readyUntil:0,computer:{name:'Renamed',platform:'darwin'}}]});
  await flush();assert.equal(card().computer?.name,'Renamed');assert.equal(reads,2);
  const index=workspace.getSnapshot().botIndex!;
  assert.deepEqual(index.changed,[id]);
  assert.equal(workspace.getSnapshot().bots[index.positions.get(id)!]?.sharedBotId,id);
});

test('A recovered channel stays unverified until its own full read completes', async t => {
  const fake = new FakeTeams();
  fake.teams = [team('team-test')];
  fake.bots = [botCard({hostOnline:true, ready:true, availability:'ready', statusExpiresAt:Date.now()+90000})];
  const workspace = new TeamsWorkspace(fake.api, 'alice', { storage: memoryStorage, environment:new EventTarget() });
  t.after(() => workspace.close());
  await flush();
  const original = fake.messages;
  const releases: Array<() => void> = [];
  fake.messages = async cmd => {
    if (cmd.action === 'listSharedBots') await new Promise<void>(resolve => releases.push(resolve));
    return original(cmd);
  };
  const recover = () => {
    fake.signal({bots:true,botFeedDown:true,botChannelsDown:3});
    fake.signal({bots:true,botFeedDown:true,botChannelsDown:2,botRecovered:true});
  };
  recover(); await flush();
  assert.equal(workspace.getSnapshot().botChannelsDown,3);
  recover();
  releases.shift()!(); await flush();
  assert.equal(workspace.getSnapshot().botsUnverified,true);
  fake.bots = [botCard({hostOnline:false,ready:false,availability:'offline'})];
  releases.shift()!(); await flush();
  assert.equal(workspace.getSnapshot().botChannelsDown,2);
  assert.equal(workspace.getSnapshot().bots[0]?.hostOnline,false);
});

test('a failed recovery keeps both channels masked until the retry succeeds', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const fake = new FakeTeams();
  fake.teams = [team('team-test')];
  fake.bots = [botCard({hostOnline:true,ready:true,availability:'ready'})];
  const original = fake.messages;
  let reads = 0;
  fake.messages = async cmd => {
    if (cmd.action === 'listSharedBots' && ++reads === 2) throw new Error('NETWORK_ERROR');
    return original(cmd);
  };
  const workspace = new TeamsWorkspace(fake.api,'alice',{storage:memoryStorage,environment:new EventTarget()});
  t.after(() => workspace.close());
  await flush();
  fake.signal({bots:true,botFeedDown:true,botChannelsDown:3});
  fake.signal({bots:true,botFeedDown:false,botChannelsDown:0,botRecovered:true});
  await flush();
  assert.equal(workspace.getSnapshot().botChannelsDown,3);
  assert.equal(reads,2);
  t.mock.timers.tick(1001);
  await flush();
  assert.equal(reads,3);
  assert.equal(workspace.getSnapshot().botChannelsDown,0);
});
