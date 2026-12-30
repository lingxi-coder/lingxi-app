import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speakTranscriptText } from '../src/renderer/audio/transcriptSpeech';

test('manual reading uses the reply session lease for speech, cancellation and release', async () => {
  const events: unknown[] = [];
  const pending = Promise.withResolvers<never>();
  const started = Promise.withResolvers<void>();
  let leaseId = '';
  const playback = speakTranscriptText({
    bootstrap: null,
    async audioRetainFlow(sessionId, id, retain) {
      if (retain) leaseId = id;
      events.push([retain ? 'retain' : 'release', sessionId, id]);
    },
    async audioCancel(lease) { events.push(['cancel', lease]); },
    async audioExecute(operation, _revision, _override, lease) {
      events.push([operation.type, operation.type === 'speak' && operation.text, lease]);
      started.resolve();
      return pending.promise;
    },
  }, 'a', '**Hello** [there](https://example.test)');
  await started.promise;
  await playback.stop();
  pending.reject(new Error('cancelled'));
  await assert.rejects(playback.done, /cancelled/);
  const lease = { sessionId: 'a', leaseId };
  assert.ok(leaseId);
  assert.deepEqual(events, [['retain', 'a', leaseId], ['speak', 'Hello there', lease], ['cancel', lease], ['release', 'a', leaseId]]);
});

test('stopping during admission never starts playback or cancels another owner', async () => {
  const admitted = Promise.withResolvers<void>();
  const events: string[] = [];
  const playback = speakTranscriptText({
    bootstrap: null,
    async audioRetainFlow(_, _id, retain) {
      events.push(retain ? 'retain' : 'release');
      if (retain) await admitted.promise;
    },
    async audioCancel() { events.push('cancel'); },
    async audioExecute() { throw new Error('unexpected playback'); },
  }, 'a', 'Hello');
  await playback.stop();
  admitted.resolve();
  await playback.done;
  assert.deepEqual(events, ['retain', 'release']);
});
