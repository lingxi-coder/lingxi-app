import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSpeech } from '../src/teams/localSpeech';

const id = 'fixture-speech-00001';

// These substitutes never install a language pack or touch a device. Only
// the explicitly supplied media track is allowed to reach recognition.
function simulatedBrowser() {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const replace = (key: string, value: unknown) => {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  };
  const device = {
    micDenied: true, available: true, entered: 0, removed: 0, starts: 0, closed: 0, stopped: 0,
    defer: false, end: () => {},
  };
  const track = { readyState: 'live', stop() { device.stopped++; } };
  class Recognizer {
    static async available({ processLocally }: { processLocally: boolean }) {
      assert.equal(processLocally, true);
      return device.available ? 'available' : 'downloadable';
    }
    get processLocally() { return this.onlyLocal; }
    set processLocally(v) { this.onlyLocal = v; }
    onlyLocal = false;
    onresult?: (result: unknown) => void;
    onend?: () => void;
    start(input: unknown) {
      assert.equal(this.onlyLocal, true);
      assert.equal(input, track);
      device.starts++;
    }
    stop() {
      this.onresult?.({ results: [{ isFinal: false, 0: { transcript: 'partial' } }, { isFinal: true, 0: { transcript: 'private' } }] });
      this.onend?.();
    }
    abort() {}
  }
  replace('window', globalThis);
  replace('document', {
    body: { append(frame: { allow: string }) { assert.equal(frame.allow, "microphone 'none'"); device.entered++; } },
    createElement(type: string) {
      assert.equal(type, 'iframe');
      return {
        contentDocument: { featurePolicy: { allowsFeature: () => !device.micDenied } },
        contentWindow: { SpeechRecognition: Recognizer }, remove() { device.removed++; },
      };
    },
  });
  replace('AudioContext', class {
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [track] } }; }
    createBuffer(_: number, length: number) { return { duration: length / 16000, getChannelData: () => new Float32Array(length) }; }
    createBufferSource() {
      return { onended: undefined as undefined | (() => void), connect() {}, start() {
        device.end = () => this.onended?.();
        if (!device.defer) queueMicrotask(device.end);
      } };
    }
    async resume() {}
    async close() { device.closed++; }
  });
  return { device, restore() {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  } };
}

test('browser speech rejects a missing device boundary, user refusal and a missing offline model', async () => {
  const { device, restore } = simulatedBrowser();
  let consent = false, missing = 0;
  const api = browserSpeech('en-US', () => consent, () => { missing++; }, () => 'local');
  try {
    assert.equal((await api({ action: 'call', id })).status, 'denied');
    assert.equal(device.entered, 0);
    consent = true;
    device.micDenied = false;
    assert.equal((await api({ action: 'call', id })).status, 'denied');
    device.micDenied = true;
    device.available = false;
    assert.equal((await api({ action: 'call', id })).status, 'denied');
    assert.equal(missing, 2);
    assert.equal(device.starts, 0);
    assert.equal(device.entered, device.removed);
  } finally { await api({ action: 'close', id }); restore(); }
});

test('an authorized local track yields final text only, and closing suppresses a late recognition callback', async () => {
  const { device, restore } = simulatedBrowser();
  const api = browserSpeech('en-US', () => true, assert.fail, () => 'local');
  try {
    assert.equal((await api({ action: 'call', id })).status, 'allowed');
    const phrase = () => api({ action: 'utterance', id, pcm: new Int16Array(16000) });
    assert.deepEqual(await phrase(), { status: 'transcribed', text: 'private' });
    device.defer = true;
    const late = phrase();
    assert.equal(device.starts, 2);
    await api({ action: 'close', id });
    device.end();
    assert.equal((await late).status, 'expired');
    assert.equal(device.closed, 2);
    assert.equal(device.stopped, 2);
    assert.equal(device.entered, device.removed);
  } finally { await api({ action: 'close', id }); restore(); }
});
