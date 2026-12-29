import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TeamRoom, type RoomHost } from '../src/teamRoom.js';
import { AudioSeats } from '../src/audioSeats.js';
import { samples } from '../src/livekitRoom.js';

for (const failure of ['approval', 'quota', 'revoke', 'other-muted', 'offline', 'spent', 'batch']) {
  test('two selected Bots keep independent decisions on ' + failure, async () => {
    const targets = ['first', 'second'];
    const attempts: string[] = [];
    const decisions: string[] = [];
    let recognized = 0;
    let checks = 0;
    const host: RoomHost = {
      current: () => true,
      canManage: () => false,
      canInvite: () => true,
      participant: () => true,
      mentionsPerson: () => false,
      destination: (bot) => bot,
      bots: () => targets.map((sharedBotId) => ({ sharedBotId, name: sharedBotId, description: '' })),
      addressees: () => [
        ...targets.map((sharedBotId) => ({ sharedBotId, name: sharedBotId })),
        { sharedBotId: 'other', name: 'Offline' },
      ],
      mayBid: async () => failure !== 'spent',
      ...(failure === 'batch' && {
        async mayBidMany(bots: readonly string[]) {
          checks++;
          assert.deepEqual(bots, targets);
          return new Set(['second']);
        },
      }),
      conversation: () => ({
        kind: 'group',
        participants: [...targets, 'other'].map((t) => 'shared_bot:' + t),
        autoReply: { targets, maxReplies: 2 },
      }),
      candidate: (bot) => ({
        eligible: true,
        async decide() {
          decisions.push(bot);
          return { bid: { tier: 'rule', score: bot === 'first' ? 1 : 0 }, hold: true };
        },
      }),
      async transcribe() {
        recognized++;
        return failure === 'offline' ? 'Offline schedule a review' : 'schedule a review';
      },
      async permit(bot, _, __, hold) {
        attempts.push('permit:' + bot + ':' + hold);
        if (failure === 'quota' && bot === 'first') throw Error('unavailable');
        return true;
      },
      async speak(bot) {
        attempts.push('speak:' + bot);
        if (bot === 'first') {
          if (failure === 'other-muted') {
            other!.control({ action: 'mute', muted: true });
            other!.control({ action: 'mute', muted: false });
          }
          if (failure === 'revoke')
            session.control({
              action: 'consent',
              scope: 'text',
              allow: false,
              bot,
              version: room.view('u').bots[0]!.consent!.version,
            });
          throw Error('declined');
        }
        return new Int16Array(samples).fill(600);
      },
    };
    const heard: number[] = [];
    const room = new TeamRoom('meeting', host, new AudioSeats(), {
      seat() {
        throw Error('unexpected admission');
      },
      listen() {},
      cut() {},
      async close() {},
      async play(pcm) {
        heard.push(pcm[0]!);
      },
    });
    const session = room.join(
      { uid: 'u', generation: 1, displayName: 'Participant', device: 'test' },
      {
        state() {},
        close() {},
      },
    );
    const other =
      failure === 'other-muted'
        ? room.join({ uid: 'b', generation: 1, displayName: 'Other', device: 'phone' }, { state() {}, close() {} })
        : undefined;
    for (const bot of targets) {
      session.control({ action: 'invite', bot });
      const { version } = room.view('u').bots.find((b) => b.id === bot)!.consent!;
      session.control({ action: 'consent', scope: 'text', allow: true, bot, version });
      other?.control({ action: 'consent', scope: 'text', allow: true, bot, version });
    }
    for (let i = 0; i < 23; i++) session.input(new Int16Array(samples).fill(i < 5 ? 3500 : 0));
    await new Promise((resolve) => setImmediate(resolve));
    await room.tick();
    room.close();
    assert.equal(recognized, 1);
    if (failure === 'batch') {
      assert.equal(checks, 1);
      assert.deepEqual(decisions, ['second']);
      assert.deepEqual(attempts, ['permit:second:true', 'speak:second']);
      assert.deepEqual(heard, [600]);
      return;
    }
    if (failure === 'offline' || failure === 'spent') {
      assert.deepEqual(decisions, []);
      assert.deepEqual(attempts, []);
      assert.deepEqual(heard, []);
      return;
    }
    assert.deepEqual(attempts, [
      'permit:first:true',
      ...(failure === 'quota' ? [] : ['speak:first']),
      ...(failure === 'revoke' ? [] : ['permit:second:true', 'speak:second']),
    ]);
    assert.deepEqual(heard, failure === 'revoke' ? [] : [600]);
  });
}

test('broadcast checks each member and bot once and recomputes eligibility on the next update', () => {
  const targets = ['a', 'b', 'c', 'd'];
  const views = new Map<string, ReturnType<TeamRoom['view']>>();
  let checks = 0, blocked = '';
  const unexpected = (): never => { throw new Error('unexpected voice operation during broadcast'); };
  const room = new TeamRoom('test', {
    current: () => true, participant: () => true, canManage: () => false,
    canInvite: (uid: string) => { checks++; return uid !== blocked; },
    bots: () => targets.map(sharedBotId => ({ sharedBotId, name: sharedBotId, description: '' })),
    destination: bot => bot, addressees: () => [], mentionsPerson: () => false,
    conversation: unexpected, mayBid: unexpected, candidate: unexpected,
    transcribe: unexpected, permit: unexpected, speak: unexpected,
  }, new AudioSeats(), {
    seat() { throw new Error('unexpected media admission'); },
    listen() {}, cut() {}, async close() {}, async play() {},
  });
  try {
    for (let n = 0; n < 8; ++n) {
      const uid = 'member' + n;
      room.join({ uid, generation: 1, device: 'test', displayName: uid }, {
        state: view => views.set(uid, view), close() {},
      });
    }
    for (const denied of ['', 'member3', '']) {
      checks = 0;
      blocked = denied;
      views.clear();
      room.reconcile();
      assert.equal(views.size, 8);
      assert.equal(checks, 8 * targets.length);
      for (const [uid, view] of views) {
        assert.equal(view.members.find(m => m.me)?.name, uid);
        assert.equal(view.bots.length, uid === denied ? 0 : targets.length);
        assert.ok(view.bots.every(bot => bot.invite === !denied));
      }
    }
  } finally { room.close(); }
});
