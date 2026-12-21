import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { BotSpeechGrants, type SpeechInputHost } from '../../../packages/teams/speech-grants';
import { joinedTranscript, planWave, recognizeParts, type SpeechProgress } from '../../../packages/teams/voice-input';
import { validateNativeAudioCommand } from '../src/shared/nativeAudio';

export function wav(seconds = 51, hz = 16000, channels = 1) {
  const size = Math.round(seconds * hz) * channels * 2;
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(hz, 24); bytes.writeUInt32LE(hz * channels * 2, 28);
  bytes.writeUInt16LE(channels * 2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(size, 40);
  for (let i = 0; i < size / 2; i++) bytes.writeInt16LE(channels === 2 && i % 2 ? -600 : 1200, 44 + i * 2);
  return new Uint8Array(bytes);
}
const id = 'synthetic-test-input-01';
const blank = (bytes: Uint8Array) => planWave(bytes).parts.map(part => ({ ...part, state: 'waiting' } as SpeechProgress));

test('bounded WAV reader validates container before recognition and decodes only the selected section', () => {
  for (const hz of [8000, 16000, 44100, 48000]) {
    const plan = planWave(wav(52, hz, 2));
    assert.equal(plan.durationMs, 52000);
    assert.deepEqual(plan.parts.map(part => [part.startMs, part.endMs]), [[0, 25000], [24350, 50000], [49350, 52000]]);
    assert.equal(plan.decode(1).length, 25650 * 16);
    assert.equal(plan.decode(2)[0], 300);
    assert.throws(() => plan.decode(-1));
  }
  for (const at of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const bytes = wav(1); bytes[at] = 0xff;
    assert.throws(() => planWave(bytes), /UNSUPPORTED_WAVE/);
  }
  assert.throws(() => planWave(wav(1801, 8000)));
  assert.throws(() => planWave(wav(0.01)));
  assert.throws(() => validateNativeAudioCommand({ type: 'bot_transcribe', pcm: 'not-allowed' }));
});

test('file grant uses a private copy, retries only missing ranges and releases on completion', async () => {
  const grants = new BotSpeechGrants();
  const bytes = wav(70);
  const parts = blank(bytes);
  const lengths: number[] = [];
  const host: SpeechInputHost = {
    scope: () => 'one', allow: async (kind, seconds) => kind === 'file' && seconds === 70,
    recognize: async samples => {
      assert.equal(samples[0], 1200);
      lengths.push(samples.length);
      if (lengths.length === 2) throw new Error('do not reveal');
      return ['a shared boundary', '', 'close the file now', 'shared boundary and close the file'][lengths.length - 1]!;
    },
  };
  const api = (request: unknown) => grants.handle(1, request, host);
  assert.equal((await api({ action: 'file', id, bytes })).status, 'allowed');
  bytes.fill(0);
  assert.equal((await api({ action: 'utterance', id, pcm: new Int16Array(16000) })).status, 'denied');
  const signal = new AbortController().signal;
  assert.equal(await recognizeParts(api, id, parts, signal, () => {}), undefined);
  assert.deepEqual(parts.map(p => p.state), ['done', 'failed', 'done']);
  assert.throws(() => joinedTranscript(parts), /INCOMPLETE/);
  assert.equal((await api({ action: 'segment', id, index: 0 })).status, 'denied');
  assert.equal(await recognizeParts(api, id, parts, signal, () => {}), 'a shared boundary\nand close the file\nnow');
  assert.deepEqual(lengths, [400000, 410400, 330400, 410400]);
  assert.equal((await api({ action: 'segment', id, index: 1 })).status, 'expired');
  grants.dispose();
});

test('a denied, cancelled, stale or foreign grant cannot recognize or return late text', async () => {
  const grants = new BotSpeechGrants();
  let allow = false, scope = 'account01', count = 0;
  let finish!: (text: string) => void;
  const host: SpeechInputHost = { scope: () => scope, allow: async () => allow,
    recognize: () => { count++; return new Promise(resolve => { finish = resolve; }); } };
  const open = () => grants.handle(9, { action: 'file', id, bytes: wav(1) }, host);
  const read = (owner = 9) => grants.handle(owner, { action: 'segment', id, index: 0 }, host);
  assert.equal((await open()).status, 'denied');
  assert.equal((await read()).status, 'expired');
  allow = true;
  assert.equal((await open()).status, 'allowed');
  assert.equal((await read(10)).status, 'expired');
  const first = read();
  await setImmediate();
  assert.equal((await read()).status, 'denied');
  grants.close(9);
  finish('must never surface');
  assert.deepEqual(await first, { status: 'expired' });
  await open();
  const second = read();
  scope = 'account02';
  finish('wrong account');
  assert.deepEqual(await second, { status: 'expired' });
  assert.equal(count, 2);
  grants.dispose();
});

test('near expiry, another segment requires explicit consent without replaying completed segments', async () => {
  let time = 0, prompts = 0, reads = 0;
  const grants = new BotSpeechGrants(() => time);
  const host: SpeechInputHost = {
    scope: () => 'account', allow: async () => ++prompts < 3, recognize: async () => String(++reads),
  };
  const id = 'test-reauthorize-123';
  await grants.handle(1, { action: 'file', id, bytes: wav(51) }, host);
  const next = (index: number) => grants.handle(1, { action: 'segment', id, index }, host);
  assert.equal((await next(0)).status, 'transcribed');
  time += 1790000;
  assert.equal((await next(1)).status, 'transcribed');
  assert.equal((await next(0)).status, 'denied');
  time += 1790000;
  assert.equal((await next(2)).status, 'expired');
  assert.equal(grants.activeInput, false);
  assert.deepEqual([prompts,reads], [3,2]);
});

test('cancelling a draft prevents permission replies from restoring it and stops segment dispatch', async () => {
  const grants = new BotSpeechGrants();
  let grant!: (allowed: boolean) => void;
  const host: SpeechInputHost = { scope: () => 'one', allow: () => new Promise(resolve => { grant = resolve; }), recognize: async () => 'unexpected' };
  const opening = grants.handle(1, { action: 'call', id }, host);
  grants.close(1); grant(true);
  assert.equal((await opening).status, 'denied');
  const abort = new AbortController();
  let sent = 0;
  await assert.rejects(recognizeParts(async () => {
    sent++; abort.abort(); return { status: 'transcribed', text: 'stale' };
  }, id, blank(wav()), abort.signal, () => {}), { name: 'AbortError' });
  assert.equal(sent, 1);
  grants.dispose();
});

test('overlap handling keeps short repeated words, removes bounded CJK overlap and cannot join across a missing part', () => {
  const rows = blank(wav(31)).map(p => ({ ...p, state: 'done' as const, text: 'go' }));
  assert.equal(joinedTranscript(rows), 'go\ngo');
  rows[0]!.text = '进入第三阶段'; rows[1]!.text = '第三阶段开始';
  assert.equal(joinedTranscript(rows), '进入第三阶段\n开始');
});

test('closing while permission is pending dismisses the exact file or call request', async () => {
  for (const action of ['file', 'call']) {
    const grants = new BotSpeechGrants();
    const signals: AbortSignal[] = [];
    const pending = grants.handle(7, { id, action, bytes: wav(1) }, {
      scope: () => 'local',
      allow: (_kind, _seconds, signal) => new Promise(resolve => {
        signals.push(signal);
        signal.addEventListener('abort', () => resolve(true), { once: true });
      }),
      recognize: async () => assert.fail('Unexpected audio'),
    });
    assert.equal(signals.length, 1);
    grants.close(9);
    assert.equal(signals[0]!.aborted, false);
    grants.close(7);
    assert.equal(signals[0]!.aborted, true);
    assert.equal((await pending).status, 'denied');
    assert.equal(grants.activeInput, false);
  }
});
