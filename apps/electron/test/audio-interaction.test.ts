import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AudioInteraction, browserAudio } from '../../../packages/teams/audio-interaction';
import { startBrowserTeamVoice } from '../../../packages/teams/voice-capture';
import { flowOwnerLabel, parseVoiceOverlayView } from '../src/shared/voiceOverlay';

test('native reservations survive browser cleanup and duplicate releases', () => {
  const finishBrowser = browserAudio.acquire()!;
  const first = browserAudio.reserveNative();
  const second = browserAudio.reserveNative();
  finishBrowser();
  assert.equal(browserAudio.acquire(), undefined);
  first();
  first();
  assert.ok(browserAudio.busy);
  assert.equal(browserAudio.playPreview(() => {}), undefined);
  second();
  assert.equal(browserAudio.busy, false);
});

test('Flow retains input and output across thinking, UI close and delayed child cleanup', () => {
  const lane = new AudioInteraction();
  const flow = {};
  const close = lane.acquire(flow)!;
  const listen = lane.acquire(flow, 'input')!;
  const play = lane.acquire(flow, 'output')!;
  assert.equal(lane.acquire(flow, 'input'), undefined);
  assert.equal(lane.acquire(flow, 'output'), undefined);
  assert.equal(lane.acquire(), undefined);
  listen();
  play();
  assert.equal(lane.acquire({}), undefined);
  const next = lane.acquire(flow, 'input')!;
  close();
  assert.ok(lane.busy);
  next();
  const recording = lane.acquire()!;
  next();
  assert.equal(lane.acquire(flow), undefined);
  recording();
  assert.ok(!lane.busy);
});

test('native Flow preempts clip playback and prevents replay until the last native owner closes', () => {
  let paused = false;
  const close = browserAudio.playPreview(() => { paused = true; close(); })!;
  const first = browserAudio.reserveNative()!;
  assert.ok(paused);
  const second = browserAudio.reserveNative()!;
  first();
  close();
  assert.equal(browserAudio.playPreview(() => {}), undefined);
  second();
  browserAudio.acquire()!();
});

test('cancel during browser permission retains the claim until the late mock track stops', async () => {
  let resolve!: (stream: MediaStream) => void;
  const pending = new Promise<MediaStream>(accept => { resolve = accept; });
  const globals = ['navigator', 'AudioContext'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let stopped = false;
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      mediaDevices: { getUserMedia: () => pending },
    } });
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: class { async close() {} } });
    const controller = new AbortController();
    const opening = startBrowserTeamVoice(controller.signal);
    controller.abort();
    assert.equal(browserAudio.acquire(), undefined);
    resolve({ getTracks: () => [{ stop() { stopped = true; } }] } as unknown as MediaStream);
    await assert.rejects(opening, { name: 'AbortError' });
    assert.ok(stopped);
    assert.ok(!browserAudio.busy);
  } finally {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('long project names keep the conversation name and whole Unicode characters', () => {
  const label = flowOwnerLabel('🚀'.repeat(100), 'Review');
  assert.equal(label, '🚀'.repeat(31) + '… · Review');
  assert.equal(flowOwnerLabel(' Team ', '  '), 'Team');
});

test('overlay accepts a bounded single-line display label and drops unrelated metadata', () => {
  const base = { phase: 'listening', language: 'en', label: 'Flow', title: '', status: '', detail: '',
    orbLabel: '', retryLabel: '', closeLabel: '', orbEnabled: true, retryVisible: false };
  assert.deepEqual(parseVoiceOverlayView(base), base);
  const view = parseVoiceOverlayView({ ...base, ownerLabel: 'Project\n· Session', path: '/private' });
  assert.equal(view.ownerLabel, 'Project · Session');
  assert.ok(!('path' in view));
  assert.equal(parseVoiceOverlayView({ ...base, ownerLabel: 'a'.repeat(500) }).ownerLabel?.length, 160);
});
