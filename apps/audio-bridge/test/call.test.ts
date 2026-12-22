import assert from 'node:assert/strict';
import test from 'node:test';
import { callTaskSubmission } from '../../../packages/teams/call-task.js';
import { isMemberExecutionCommand } from '../../../packages/teams/execution-validation.js';
import { CallConsent, type Delivery } from '../src/consent.js';
import { callRound } from '../src/replyRound.mjs';
import { AudioSeats } from '../src/audioSeats.js';
import { callBid } from '../../electron/src/main/teams/callReply.js';
import { defaultAutoReply } from '../../electron/src/main/bots/store.js';

const people = ['alice', 'bob', 'carol'];
const pcm = new Int16Array(960).fill(42);
const sample = 'SYNTHETIC_ONLY_MARKER_31';
const speaker = { uid: 'alice', displayName: 'A' };
function fixture() {
  let now = 10_000, route = 'processor1';
  const seats = new AudioSeats(() => now);
  const alice = seats.join({ uid: 'alice', device: 'web', call: 'team' }, true)!;
  const bob = seats.join({ uid: 'bob', device: 'android', call: 'team' }, true)!;
  const room = new CallConsent('team', seats, {
    participant: member => [...people, 'new', 'manager', 'maintainer'].includes(member),
    canInvite: (member, bot) => people.includes(member) && ['one','two'].includes(bot),
    canManage: (member, bot) => member === 'manager' || member === 'maintainer' && bot === 'one',
    destination: () => route,
  }, () => now);
  room.reconcile(people);
  const calls = { asr: 0, bids: [] as unknown[], original: [] as string[] };
  const delivery: Delivery = {
    async transcribe() { calls.asr++; return sample; },
    async decide(bot, text, signal) {
      const result = await callBid({
        bot: { sharedBotId: bot, name: bot, description: '' }, conversation: { kind: 'channel' },
        addressed: false, eligible: true, settings: { ...defaultAutoReply(), keywords: [sample], approval: 'always' },
      }, speaker, text, now, signal);
      calls.bids.push(result);
    },
    original(bot, copy) { assert.notEqual(copy, pcm); assert.deepEqual(copy, pcm); calls.original.push(bot); },
  };
  function allow(bot: string, type: 'text' | 'raw' = 'text') {
    const version = room.status(bot)!.version;
    for (const member of people) assert.ok(room.consent(member, bot, version, type, true, 500));
  }
  return { room, seats, alice, bob, calls, delivery, allow, advance: () => { now += 501; }, change: () => { route = 'processor2'; } };
}

test('no backfill, one ASR pass, two existing auto-reply bids, separate scoped original', async () => {
  const { room, alice, bob, calls, delivery, allow, advance } = fixture();
  const first = room.invite('alice','one')!;
  assert.equal(room.invite('new','one'), undefined);
  assert.equal(room.invite('alice','unknown'), undefined);
  assert.equal(room.consent('new','one',first,'text',true), false);
  assert.equal(room.consent('bob','one',first,'raw',true,10), false);
  for (const member of people.slice(0,2)) room.consent(member,'one',first,'text',true);
  assert.equal(room.begin(alice, 1), undefined);
  assert.deepEqual(calls, { asr: 0, original: [], bids: [] });
  room.consent('carol','one',first,'text',true);
  assert.equal(room.begin(alice, 1), undefined);
  const prior = room.begin(alice, 2)!;
  room.invite('alice','two');
  allow('two');
  allow('one','raw');
  await prior(pcm, delivery);
  assert.equal(calls.bids.length, 1);
  assert.equal(calls.original.length, 0);
  const utterance = room.begin(alice, 3)!;
  await Promise.all([utterance(pcm, delivery), utterance(pcm, delivery)]);
  assert.equal(calls.asr, 2);
  assert.equal(calls.bids.length, 3);
  assert.deepEqual(calls.bids[2], { bid: { tier: 'rule' }, hold: true });
  assert.deepEqual(calls.original, ['one']);
  advance();
  await room.begin(bob,1)!(pcm, delivery);
  assert.deepEqual(calls.original, ['one']);
  assert.ok(!JSON.stringify({ calls, view: room.status('one') }).includes(sample));
});

test('pending results fenced on membership, consent, host rotation, removal and disconnect', async () => {
  for (const event of ['join', 'withdraw', 'rotate', 'remove', 'disconnect']) {
    const { room, alice, calls, delivery, allow, change } = fixture();
    const version = room.invite('alice','one')!;
    allow('one');
    const pending = Promise.withResolvers<string>();
    let signal: AbortSignal | undefined;
    const task = room.begin(alice, 1)!(pcm, {
      ...delivery, transcribe: async (_, s) => { signal = s; return pending.promise; },
    });
    if (event === 'join') room.reconcile([...people, 'new']);
    if (event === 'withdraw') room.consent('bob','one',version,'text',false);
    if (event === 'rotate') { change(); room.reconcile(people); }
    if (event === 'remove') { assert.equal(room.remove('bob','one'), false); assert.equal(room.remove('maintainer','one'), true); }
    if (event === 'disconnect') room.close();
    assert.ok(signal?.aborted, event);
    assert.equal(room.consent('bob','one',version,'text',true), false);
    pending.resolve(sample);
    await task;
    assert.equal(calls.bids.length, 0);
    assert.equal(room.begin(alice, 2), undefined);
  }
});

test('old device cannot submit buffered audio after mute, transfer or hangup', async () => {
  const { room, seats, alice, delivery, calls, allow } = fixture();
  room.invite('alice','one');
  allow('one');
  const beforeMute = room.begin(alice, 1)!;
  seats.mute(alice, true);
  assert.equal(room.begin(alice, 2), undefined);
  seats.mute(alice, false);
  await beforeMute(pcm, delivery);
  assert.equal(calls.asr, 0);
  const during = room.begin(alice, 2)!(pcm, delivery);
  const request = seats.transfer(alice, { uid: 'alice', call: 'team', device: 'ios' }, true)!;
  const next = seats.released(alice, request, { captureClosed: true, playbackClosed: true }, true)!;
  await during;
  assert.equal(calls.bids.length, 0);
  assert.equal(room.begin(alice, 3), undefined);
  assert.equal(room.begin({ ...next }, 1), undefined);
  await room.begin(next, 1)!(pcm, delivery);
  assert.equal(calls.bids.length, 1);
  seats.hangup(next);
  assert.equal(room.begin(next, 2), undefined);
});

test('withdraw only one Bot, even when recognition is shared', async () => {
  const { room, alice, calls, delivery, allow } = fixture();
  for (const bot of ['one','two']) { room.invite('alice',bot); allow(bot); }
  const task = room.begin(alice, 1)!(pcm, delivery);
  room.remove('manager','one');
  await task;
  assert.equal(calls.bids.length, 1);
  assert.ok(room.remove('alice','two'));
});

test('auto-reply eligibility, cooldown, direct address and approval are shared with chat', async () => {
  const candidate = { bot: { sharedBotId: 'one', name: 'one', description: '' }, conversation: { kind: 'channel' },
    addressed: false, eligible: true, settings: { ...defaultAutoReply(), keywords: [sample], cooldownSec: 30 }, lastReplyAt: 8_000 };
  const args = [speaker, sample, 10_000, new AbortController().signal] as const;
  assert.equal((await callBid(candidate, ...args))?.bid.tier, 'decline');
  assert.equal((await callBid({ ...candidate, addressed: true }, ...args))?.bid.tier, 'addressed');
  assert.equal(await callBid({ ...candidate, eligible: false }, ...args), undefined);
});

const released = { captureClosed: true, playbackClosed: true };
test('all 12 directed client pairs in personal and group calls, no simultaneous use', () => {
  const platforms = ['desktop','ios','android','web'];
  let count = 0;
  for (const call of ['personal', 'team']) for (const device of platforms) for (const target of platforms) {
    if (device === target) continue;
    const seats = new AudioSeats();
    const endpoint = { uid: 'a', device, call };
    const next = { ...endpoint, device: target };
    const original = seats.join(endpoint, true)!;
    seats.mute(original, true);
    assert.equal(seats.join(next, true), undefined);
    assert.equal(seats.transfer(original, next, false), undefined);
    assert.equal(seats.status(original), 'muted');
    const request = seats.transfer(original, next, true)!;
    assert.equal(seats.transfer(original, next, true), undefined);
    assert.equal(seats.status(original), 'releasing');
    assert.equal(seats.released(original, request, { ...released, captureClosed: false }, true), undefined);
    assert.equal(seats.released(original, request, { ...released, playbackClosed: false }, true), undefined);
    assert.equal(seats.released(original, request+1, released, true), undefined);
    const lease = seats.released(original, request, released, true)!;
    assert.equal(seats.status(lease), 'muted');
    assert.equal(seats.status(original), 'inactive');
    assert.equal(seats.released(original, request, released, true), undefined);
    seats.mute(lease, false);
    assert.equal(seats.status(lease), 'active');
    seats.released(lease, seats.hangup(lease)!, released, false);
    assert.equal(seats.status(lease), 'inactive');
    count++;
  }
  assert.equal(count, 24);
});

test('live bids share Teams filtering, ranking, max replies and the existing approval gate', async () => {
  const { room, alice, delivery, allow } = fixture();
  const conversation = {
    kind: 'group', participants: ['shared_bot:one','shared_bot:two','shared_bot:other'],
    autoReply: { targets: ['one','two','other'], maxReplies: 1 },
    executionPolicy: { targets: ['one','two'] },
  };
  const bots = ['one','two','other'].map(sharedBotId => ({ sharedBotId, name: sharedBotId }));
  const eligible = (id: string) => room.status(id)?.listening === true;
  const start = (text: string, mentionsPeople = false) =>
    callRound({ conversation, bots, text, mentionsPeople, eligible, utteranceId: 'synthetic' });
  assert.deepEqual(start(sample).candidates, []);
  for (const bot of ['one','two']) { room.invite('alice', bot); allow(bot); }
  assert.deepEqual(start(sample, true).candidates, []);
  assert.deepEqual(start('other').candidates, []);
  assert.deepEqual(start('one').candidates, [{ id: 'one', addressed: true }]);
  const round = start(sample);
  await room.begin(alice, 1)!(pcm, { ...delivery, async decide(id, text, signal) {
    const verdict = await callBid({ bot: { sharedBotId: id, name: id, description: '' },
      conversation, addressed: false, eligible: eligible(id),
      settings: { ...defaultAutoReply(), keywords: [sample], approval: 'always' },
    }, speaker, text, 1000, signal);
    assert.equal(round.submit(id, verdict), true);
    assert.equal(round.submit(id, verdict), false);
  } });
  const winners = round.settle();
  assert.equal(winners.length, 1);
  assert.equal(winners[0].hold, true);
  assert.deepEqual(round.settle(), []);
  const late = start(sample);
  late.submit('one', { bid: { tier: 'rule' }, hold: false });
  late.submit('two', { bid: { tier: 'run' }, hold: true });
  room.remove('alice','one');
  assert.deepEqual(late.settle(), [{ id: 'two', hold: true }]);
});

test('unreachable transport never opens capture and lost release receipt never reports success', () => {
  let now = 0;
  const seats = new AudioSeats(() => now, 100);
  const endpoint = { uid: 'alice', call: 'room', device: 'desktop' };
  assert.equal(seats.join(endpoint, false), undefined);
  const owner = seats.join(endpoint, true)!;
  const request = seats.transfer(owner, { ...endpoint, device: 'ios' }, true)!;
  now = 101;
  seats.heartbeat(owner);
  assert.equal(seats.status(owner), 'unconfirmed');
  assert.equal(seats.released(owner, request, released, true), undefined);
  assert.equal(seats.join(endpoint, true), undefined);
  const retry = seats.hangup(owner)!;
  seats.released(owner, retry, released, false);
  assert.equal(seats.status(owner), 'inactive');
});

test('confirmed assignment outlives speech interruption, transfer and hangup, and retries the original Teams submission', async () => {
  const caller = { uid: 'alice', device: 'web', call: 'team' };
  const { room, seats, alice, delivery, calls, allow } = fixture();
  const lease = alice;
  room.invite('alice','one');
  allow('one');
  await room.begin(alice,1)!(pcm, delivery);
  const effects: string[] = [], replies: string[] = [];
  const commands = new Map<string, Promise<void>>();
  const finish = Promise.withResolvers<void>();
  let started = 0, attempts = 0;
  const submit = callTaskSubmission({
    teamId: 'team_0001', generation: 1, conversationId: 'group_0001', sharedBotId: 'bot_0001',
    assignmentId: 'task_0001', text: 'Check build',
  }, async command => {
    attempts++;
    assert.ok(isMemberExecutionCommand(command));
    assert.ok(!JSON.stringify(command).includes(sample));
    if (!commands.has(command.commandId)) {
      started++;
      commands.set(command.commandId, finish.promise.then(() => {
        effects.push(command.payload.text);
        replies.push(command.payload.conversationId);
      }));
      throw new Error('lost receipt');
    }
    return commands.get(command.commandId)!;
  });
  assert.equal(started, 0);
  await assert.rejects(submit(), /lost receipt/);
  const concurrent = Promise.all([submit(), submit()]);
  const transfer = seats.transfer(lease, { ...caller, device: 'ios' }, true)!;
  const next = seats.released(lease, transfer, released, true)!;
  const stop = seats.hangup(next)!;
  assert.equal(seats.status(next), 'releasing');
  seats.released(next, stop, released, false);
  room.close();
  assert.equal(calls.bids.length, 1);
  assert.equal(replies.length, 0);
  finish.resolve();
  await concurrent;
  await submit();
  assert.equal(started, 1);
  assert.equal(attempts, 2);
  assert.deepEqual(effects, ['Check build']);
  assert.deepEqual(replies, ['group_0001']);
});

test('a playback grant cannot be reused after withdrawal or reapproval',()=>{
  const seats=new AudioSeats();
  const room=new CallConsent('test',seats,{participant:()=>true,canInvite:()=>true,canManage:()=>false,destination:()=> 'owner'});
  room.reconcile(['alice']);
  const version=room.invite('alice','one')!;
  assert.equal(room.playback('one'),undefined);
  room.consent('alice','one',version,'text',true);
  const grant=room.playback('one')!;
  assert.equal(grant.aborted,false);
  room.consent('alice','one',version,'text',false);
  assert.equal(grant.aborted,true);
  room.consent('alice','one',room.status('one')!.version,'text',true);
  assert.notEqual(grant,room.playback('one'));
  assert.equal(grant.aborted,true);
  room.close();
});

test('a hung-up endpoint can acknowledge after its heartbeat expires without losing its receipt',()=>{
  let time=0;
  const seats=new AudioSeats(()=>time,15000);
  const endpoint={uid:'user',device:'phone',call:'room'};
  const lease=seats.join(endpoint,true)!;
  time=14990;
  const request=seats.hangup(lease)!;
  time=16000;
  assert.ok(!seats.join(endpoint,true));
  assert.equal(seats.capture(lease,'room'),undefined);
  seats.released(lease,request,{captureClosed:true,playbackClosed:true},false);
  assert.ok(seats.join(endpoint,true));
});
