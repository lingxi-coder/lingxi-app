import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommittedAudioRefresh } from '../src/renderer/bridge/useBridge.js';
import { audioConversationGate } from '../src/renderer/audio/audioFeatureGate.js';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration.js';
import { defaultNativeAudioSnapshot, type NativeAudioResponse, type NativeAudioSnapshot } from '../src/shared/nativeAudio.js';

function setup() {
  const voice = audioConfigurationDefaults();
  voice.conversation.mode = 'realtime';
  const answers: Array<(ready: boolean) => void> = [];
  const applied: boolean[] = [];
  let owner = { sessionId: 'A' };
  const refresh = createCommittedAudioRefresh(
    () => owner,
    () => new Promise<NativeAudioResponse>(resolve => {
      const { sessionId } = owner;
      answers.push(ready => resolve({
        type: 'snapshot',
        snapshot: {
          ...defaultNativeAudioSnapshot(),
          sessionContext: { sessionId, profileId: 'openai-chatgpt' },
          realtimeReadiness: { supported: true, ready },
        },
      }));
    }),
    (snapshot: NativeAudioSnapshot) => applied.push(audioConversationGate(voice, snapshot).ready),
  );
  return { refresh, answers, applied, change: (sessionId: string) => { owner = { sessionId }; } };
}

test('a handshake or revision change supersedes an earlier read even for the same session', async () => {
  const { refresh, answers, applied, change } = setup();
  const startup = refresh();
  change('A');
  const connected = refresh();
  assert.equal(refresh(), connected, 'Settings and Flow use one pending read');
  answers[0](false);
  await startup;
  assert.equal(refresh(), connected, 'an old reply cannot retire the current flight');
  answers[1](true);
  await connected;
  assert.deepEqual(applied, [true]);
  const focus = refresh();
  assert.notEqual(focus, connected, 'a later check always re-reads current permissions');
  change('A');
  const edited = refresh();
  answers[3](false);
  await edited;
  answers[2](true);
  await focus;
  assert.deepEqual(applied, [true, false]);
});

test('navigating away and back cannot revive a late ready result', async () => {
  const { refresh, answers, applied, change } = setup();
  const old = refresh();
  change('B');
  const other = refresh();
  change('A');
  const current = refresh();
  answers[2](false);
  answers[1](true);
  answers[0](true);
  await Promise.all([current, old, other]);
  assert.deepEqual(applied, [false]);
});

test('an IPC failure releases the read so a new gesture can refresh', async () => {
  const owner = { sessionId: 'A' };
  let reads = 0;
  const refresh = createCommittedAudioRefresh(() => owner, async () => {
    if (++reads === 1) throw new Error('offline');
    return { type: 'snapshot', snapshot: defaultNativeAudioSnapshot() };
  }, () => {});
  await assert.rejects(refresh(), /offline/);
  assert.equal((await refresh()).type, 'snapshot');
  assert.equal(reads, 2);
});

test('a cooldown deadline supersedes an old shared preview and a new account event wins over its response', async () => {
  const { VoicePreviewRequests } = await import('../src/renderer/audio/voiceQuotaRefresh');
  const owner = { sessionId: 'chat' };
  const previews = new VoicePreviewRequests();
  const issued: Array<ReturnType<typeof Promise.withResolvers<NativeAudioResponse>>> = [];
  const applied: NativeAudioSnapshot[] = [];
  const checks: number[] = [];
  const refresh = createCommittedAudioRefresh(() => owner, () => {
    const request = Promise.withResolvers<NativeAudioResponse>();
    issued.push(request);
    return request.promise;
  }, snapshot => applied.push(snapshot), previews, started => checks.push(started));
  const response = (id: string) => ({ type: 'snapshot' as const, snapshot: {
    ...defaultNativeAudioSnapshot(), sessionContext: { sessionId: 'chat', profileId: 'account.' + id },
  } });
  const old = refresh();
  assert.equal(refresh(), old);
  const recheck = refresh(true);
  assert.notEqual(old, recheck);
  issued[0]!.resolve(response('A'));
  await old;
  previews.published(response('B').snapshot);
  issued[1]!.resolve(response('A'));
  await recheck;
  assert.deepEqual(applied, []);
  assert.deepEqual(checks, []);
  const ready = refresh();
  issued[2]!.resolve(response('B'));
  await ready;
  assert.equal(checks.length, 1);
  assert.equal(applied[0]?.sessionContext?.profileId, 'account.B');
});
