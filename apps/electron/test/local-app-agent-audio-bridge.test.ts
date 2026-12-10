import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { LOCAL_APP_PCM_WORKLET } from '../src/preload/localAppSdk.ts';

test('live model port receives unmodified PCM before the end of the utterance, then closes', () => {
  let Processor: any;
  class ProcessorBase { port = { onmessage: undefined }; }
  runInNewContext(LOCAL_APP_PCM_WORKLET, {
    AudioWorkletProcessor: ProcessorBase,
    Float32Array,
    registerProcessor(name: string, klass: any) { assert.equal(name, 'lingxi-pcm'); Processor = klass; },
  });
  const worklet = new Processor();
  let frames = 0, closed = false;
  const audio = [[new Float32Array(128).fill(0.25)]];
  assert.equal(worklet.process(audio), true);
  worklet.port.onmessage({ ports: [{
    postMessage(frame: Float32Array, transfer: ArrayBuffer[]) {
      assert.equal(transfer[0], frame.buffer);
      assert.equal(frame.length, 640);
      assert.ok(frame.every(x => x === 0.25));
      frames++;
    },
    close() { closed = true; },
  }] });
  for (let i = 0; i < 4; i++) assert.equal(worklet.process(audio), true);
  assert.equal(frames, 0);
  assert.equal(worklet.process(audio), true);
  assert.equal(frames, 1);
  assert.equal(closed, false);
  for (let i = 5; i < 999; i++) assert.equal(worklet.process(audio), true);
  assert.equal(worklet.process(audio), false);
  assert.equal(frames, 200);
  assert.equal(closed, true);
});
