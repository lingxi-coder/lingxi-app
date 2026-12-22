import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TeamRoom, type RoomHost } from '../src/teamRoom.js';
import { AudioSeats } from '../src/audioSeats.js';
import { samples } from '../src/roomMixer.js';

for (const failure of ['approval', 'quota', 'revoke', 'other-muted', 'offline', 'spent']) {
  test('two selected Bots keep independent decisions on ' + failure, async () => {
    const targets = ['first', 'second'];
    const attempts: string[] = [];
    const decisions: string[] = [];
    let recognized = 0;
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
    const room = new TeamRoom('meeting', host, new AudioSeats(), {
      async mix(_frames, speech) {
        return _frames.map(() => speech.slice());
      },
      close() {},
    });
    const heard: number[] = [];
    const session = room.join(
      { uid: 'u', generation: 1, displayName: 'Participant', device: 'test' },
      {
        state() {},
        audio(pcm) {
          heard.push(pcm[0]!);
        },
        cut() {},
        close() {},
      },
    );
    const other =
      failure === 'other-muted'
        ? room.join(
            { uid: 'b', generation: 1, displayName: 'Other', device: 'phone' },
            { state() {}, audio() {}, cut() {}, close() {} },
          )
        : undefined;
    for (const bot of targets) {
      session.control({ action: 'invite', bot });
      const { version } = room.view('u').bots.find((b) => b.id === bot)!.consent!;
      session.control({ action: 'consent', scope: 'text', allow: true, bot, version });
      other?.control({ action: 'consent', scope: 'text', allow: true, bot, version });
    }
    for (let i = 0; i < 23; i++) session.input(i, new Int16Array(samples).fill(i < 5 ? 3500 : 0));
    await new Promise((resolve) => setImmediate(resolve));
    await room.tick();
    room.close();
    assert.equal(recognized, 1);
    if (failure === 'offline' || failure === 'spent') {
      assert.deepEqual(decisions, []);
      assert.deepEqual(attempts, []);
      assert.deepEqual(heard, [0]);
      return;
    }
    assert.deepEqual(attempts, [
      'permit:first:true',
      ...(failure === 'quota' ? [] : ['speak:first']),
      ...(failure === 'revoke' ? [] : ['permit:second:true', 'speak:second']),
    ]);
    assert.deepEqual(heard, [failure === 'revoke' ? 0 : 600]);
  });
}
