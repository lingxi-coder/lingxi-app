import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyProbe, completeStream, detectTone } from './livekitTiming.mjs';

test('LiveKit keeps the capture deadline even if a timer fires early', () => {
  assert.equal(classifyProbe(1001, 1000, 1850).status, 'ok');
  assert.equal(classifyProbe(1001, 1000, 1850.01).status, 'late');
});

test('a delayed sender cannot hide an end-to-end timeout', () => {
  assert.deepEqual(classifyProbe(1000, 1152, 1850), { status: 'ok', elapsed: 698, fromSchedule: 850 });
  assert.equal(classifyProbe(1000, 1152, 1850.01).status, 'backlogged');
  assert.equal(classifyProbe(1000, 1152, 1980).status, 'backlogged');
  assert.equal(classifyProbe(1000, 1152, 2002.01).status, 'late');
});

test('missing timestamps or a buffered earlier tone fail the probe', () => {
  assert.equal(classifyProbe(1000, 1152, 1151).status, 'stale');
  assert.equal(classifyProbe(1000, 1152, undefined).status, 'missing');
  assert.equal(classifyProbe(1000, NaN, 1980).status, 'missing');
  assert.equal(classifyProbe(Infinity, 1152, 1980).status, 'missing');
});

test('a late tone in a PCM batch keeps the callback timestamp', () => {
  const wave = (n) => Float64Array.from({ length: 960 }, (_, i) => 2 * Math.PI * n * i / 960);
  const target = { sin: wave(9).map(Math.sin), cos: wave(9).map(Math.cos) };
  const data = new Int16Array(5 * 960);
  assert.equal(detectTone(data, target), 0);
  data.set(wave(10).map((x) => 6000 * Math.sin(x)));
  assert.equal(detectTone(data, target), 0);
  data.set(target.sin.map((x) => 6000 * x), 4 * 960);
  assert(detectTone(data, target) > 0.99);
  assert.equal(classifyProbe(0, 0, 851).status, 'late');
  assert.throws(() => detectTone(data.subarray(1), target), /unaligned/);
});

test('a complete PCM stream needs the full sample count and bounded gaps', () => {
  const duration = 31 * 1200;
  const samples = 31 * 60 * 960;
  assert(completeStream({ samples, gap: 850 }, duration));
  assert(!completeStream({ samples: samples - 1, gap: 1 }, duration));
  assert(!completeStream({ samples: samples * 2, gap: 850.001 }, duration));
  assert(!completeStream({ samples: Infinity, gap: 0 }, duration));
  assert(!completeStream({ samples, gap: NaN }, duration));
});
