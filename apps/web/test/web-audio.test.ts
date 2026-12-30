import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { AssistantActions } from '../../../packages/chat-ui/AssistantActions';
import test from 'node:test';
import type { VaultProvider } from '../../../packages/llm-vault/contracts';
import { createRequire } from 'node:module';
import { createElement, Fragment } from 'react';
import { createLlmClient } from '../src/chat/agent/client';
import { useWebAudio, voiceFailurePanel, webAudioRoute } from '../src/chat/agent/WebAudio';

test('voice guidance distinguishes account issues from browser failures', () => {
  assert.equal(voiceFailurePanel({ code: 'UPSTREAM_QUOTA' }), 'quota');
  assert.equal(voiceFailurePanel({ code: 'UPSTREAM_RATE_LIMITED' }), 'rate');
  assert.equal(voiceFailurePanel({ code: 'UPSTREAM_AUTH' }), 'auth');
  assert.equal(voiceFailurePanel(new Error('private')), 'failed');
  assert.equal(voiceFailurePanel({code: 'AUDIO_BUSY'}), 'busy');
});

const providers = [
  { id: 'other', webUsable: true, audio: { speech: 'tts', recognition: 'asr' } },
  { id: 'session', webUsable: true, audio: { recognition: 'voice' } },
] as VaultProvider[];

test('cloud audio bounds token, send and response parsing without repeating a paid request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  for (const input of [{ kind: 'recognition', wav: 'AAAA' }, { kind: 'speech', text: 'hello' }] as const) {
    for (const stage of ['token', 'fetch', 'body', 'quota', 'success', 'cancel']) {
      let resume!: (token: string) => void;
      let sends = 0;
      const client = createLlmClient(async () => stage === 'token' || stage === 'cancel'
        ? new Promise<string>(resolve => { resume = resolve; }) : 'token', 'https://unused.test', async (_url, init) => {
        sends++;
        assert.equal(init?.signal?.aborted, false);
        if (stage === 'fetch') return new Promise<Response>(() => {});
        if (stage === 'body') return { ok: true, json: () => new Promise(() => {}) } as Response;
        if (stage === 'quota') return Response.json({ error: { code: 'QUOTA_EXHAUSTED' } }, { status: 429 });
        return Response.json({ text: 'ok' });
      });
      const owner = new AbortController();
      const pending = client.audio!({ ...input, providerId: 'test', revision: 1, generationId: null }, owner.signal);
      if (stage === 'success') assert.deepEqual(await pending, { text: 'ok' });
      else if (stage === 'quota') await assert.rejects(pending, { code: 'QUOTA_EXHAUSTED' });
      else {
        const rejected = assert.rejects(pending, { name: stage === 'cancel' ? 'AbortError' : 'TimeoutError' });
        await tick();
        if (stage === 'cancel') owner.abort();
        else t.mock.timers.tick(stage === 'token' ? 10_000 : 300_000);
        await rejected;
        resume?.('late');
        await tick();
      }
      assert.equal(sends, stage === 'token' || stage === 'cancel' ? 0 : 1);
    }
  }
});

test('web audio keeps the exact manual choice, then the active provider, then the browser', () => {
  const resolve = (kind: 'speech' | 'recognition', choice: string) => webAudioRoute(kind, choice, providers, 'session', true, true);
  assert.equal(resolve('recognition', 'automatic')?.modelId, 'voice');
  assert.equal(resolve('speech', 'automatic')?.source, 'system');
  assert.equal(resolve('recognition', 'provider:other')?.profileId, 'other');
  assert.equal(resolve('recognition', 'system')?.source, 'system');
  assert.equal(resolve('speech', 'provider:gone'), null);
  assert.equal(webAudioRoute('speech', 'automatic', providers, 'session', false, true), null);
  assert.equal(webAudioRoute('recognition', 'automatic', providers, undefined, true, true)?.source, 'system');
});

test('system dictation waits for ready and holds the lane until a cancelled recognizer ends', async t => {
  const { create, act } = createRequire(import.meta.url)('react-test-renderer');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'SpeechRecognition');
  t.after(() => previous ? Object.defineProperty(globalThis, 'SpeechRecognition', previous) : Reflect.deleteProperty(globalThis, 'SpeechRecognition'));
  let current!: FakeRecognizer;
  class FakeRecognizer {
    onstart!: () => void;
    onend!: () => void;
    start() { current = this; }
    stop() { throw new Error('already stopping'); }
    abort() { throw new Error('already ending'); }
  }
  Object.defineProperty(globalThis, 'SpeechRecognition', { value: FakeRecognizer, configurable: true });
  const { browserAudio } = await import('../../../packages/teams/audio-interaction');
  function Controls() {
    const audio = useWebAudio({ locale: 'en', scope: 'test', insert: () => assert.fail('stale result') });
    return createElement(Fragment, null, audio.notice, audio.controls);
  }
  let tree: any;
  await act(async () => { tree = create(createElement(Controls)); });
  const button = (label: string) => tree.root.findByProps({ 'aria-label': label });
  await act(async () => { button('Dictate').props.onClick(); });
  assert.ok(button('Cancel audio'));
  await act(async () => { current.onstart(); });
  assert.ok(button('Finish dictation'));
  await act(async () => { tree.unmount(); });
  assert.ok(browserAudio.busy);
  const original = current;
  await act(async () => { tree = create(createElement(Controls)); });
  await act(async () => { button('Dictate').props.onClick(); });
  assert.equal(current, original);
  assert.match(tree.root.findByProps({ role: 'status' }).children[0], /Finish the current recording/);
  await act(async () => { tree.unmount(); });
  original.onend();
  assert.ok(!browserAudio.busy);
  await act(async () => { tree = create(createElement(Controls)); });
  await act(async () => { button('Dictate').props.onClick(); });
  await act(async () => { current.onstart(); });
  await act(async () => { button('Finish dictation').props.onClick(); });
  assert.ok(button('Dictate'));
  assert.ok(browserAudio.busy);
  await act(async () => { current.onend(); });
  assert.ok(!browserAudio.busy);
  await act(async () => { tree.unmount(); });
});

test('an unavailable microphone or realtime action refreshes configuration and offers settings without starting capture', async () => {
  const { create, act } = createRequire(import.meta.url)('react-test-renderer');
  let refreshes = 0, settings = 0;
  function Controls() {
    const audio = useWebAudio({ locale: 'en', uid: 'user', scope: 'a', active: 'session', providers,
      insert: () => assert.fail('unexpected transcription'), refresh: () => { refreshes++; }, configure: () => { settings++; } });
    return createElement(Fragment, null, audio.notice, audio.controls);
  }
  let tree: any;
  await act(async () => { tree = create(createElement(Controls)); });
  for (const label of ['Dictate', 'Realtime voice and settings']) {
    await act(async () => { tree.root.findByProps({ 'aria-label': label }).props.onClick(); });
    assert.equal(tree.root.findByProps({ role: 'status' }).children[0].includes('unavailable'), true);
    const buttons = tree.root.findAllByType('button');
    buttons.find((item: any) => item.children[0] === 'Model services').props.onClick();
    await act(async () => { buttons.find((item: any) => item.children[0] === 'Close').props.onClick(); });
  }
  assert.equal(settings, 2);
  assert.equal(refreshes, 2);
  act(() => tree.unmount());
});

test('provider dictation caps GLM capture at the sample boundary and cancels when the session changes', async t => {
  const { create, act } = createRequire(import.meta.url)('react-test-renderer');
  function browser(name: string, value: unknown) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else Reflect.deleteProperty(globalThis, name); });
  }
  let released = 0, frames = 0;
  browser('navigator', { language: 'zh-CN', mediaDevices: {
    async getUserMedia() { return { getTracks: () => [{ stop() { released++; } }] }; },
  } });
  browser('AudioContext', class {
    sampleRate = 16_000;
    audioWorklet = { async addModule() {} };
    createMediaStreamSource() { return { connect: (node: unknown) => node, disconnect() {} }; }
    async resume() {}
    async close() {}
  });
  browser('AudioWorkletNode', class {
    constructor(_context: unknown, _name: string, options: AudioWorkletNodeOptions) { frames = options.processorOptions!.maxFrames; }
    port = { onmessage(_event: unknown) {}, close() {}, postMessage() { this.onmessage({ data: new Float32Array(frames) }); } };
    connect() {}
    disconnect() {}
  });
  browser('Audio', class {});
  let failure: string | undefined;
  const sent: Record<string, string>[] = [];
  const drafts: string[] = [];
  const client = createLlmClient(async () => 'test', 'https://example.test', async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    if (failure) return Response.json({ error: { code: failure } }, { status: 429 });
    return Response.json({ text: 'hello' });
  });
  const glm = { ...providers[1], revision: 4, generationId: 'v1', audio: { recognition: 'glm-asr-2512', speech: 'glm-tts' } };
  function Controls({ scope }: { scope: string }) {
    const audio = useWebAudio({ client, locale: 'en', uid: 'user', scope, active: glm.id, providers: [glm],
      insert: text => drafts.push(text) });
    return createElement(Fragment, null, audio.controls, audio.notice, createElement(AssistantActions, {
      locale: 'en', messageKey: 'reply', text: 'test', speech: audio.readAction('reply', 'test'),
    }));
  }
  let tree: any;
  const click = (label: string) => act(async () => { tree.root.findByProps({ 'aria-label': label, type: 'button' }).props.onClick(); });
  await act(async () => { tree = create(createElement(Controls, { scope: 'one' })); });
  t.after(() => { act(() => tree.unmount()); });
  await click('Dictate');
  assert.equal(frames, 30 * 16_000);
  await act(async () => { tree.update(createElement(Controls, { scope: 'two' })); });
  assert.equal(released, 1);
  assert.equal(sent.length, 0);
  await click('Dictate');
  await click('Finish dictation');
  assert.equal(released, 2);
  assert.equal(sent.length, 1);
  const { wav, ...pin } = sent[0];
  assert.deepEqual(pin, { providerId: glm.id, revision: 4, generationId: 'v1', kind: 'recognition' });
  assert.equal(Buffer.from(wav, 'base64').length, 44 + 30 * 32_000);
  assert.deepEqual(drafts, ['hello']);
  for (const [code, message] of [
    ['UPSTREAM_QUOTA', /quota exhausted/], ['UPSTREAM_RATE_LIMITED', /Too many audio/], ['UPSTREAM_AUTH', /credentials/],
  ] as const) {
    failure = code;
    await click('Dictate');
    await click('Finish dictation');
    assert.match(tree.root.findByProps({ role: 'status' }).children.join(''), message);
    await click('Read aloud');
    assert.match(tree.root.findByProps({ role: 'status' }).children.join(''), message);
  }
  assert.equal(sent.length, 7);
  assert.deepEqual(drafts, ['hello']);
  await act(async () => { tree.update(createElement(Controls, { scope: 'three' })); });
  assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
});

test('voice settings show the automatic service, update a long selection and flag a missing provider', async t => {
  const { create, act } = createRequire(import.meta.url)('react-test-renderer');
  const label = 'Project account with a long name';
  const model = 'speech-model-with-a-long-version-suffix';
  const provider = { ...providers[0], label, audio: { speech: model } };
  const client = createLlmClient(async () => 'test', 'https://example.test', async () => assert.fail('unexpected audio request'));
  function Controls({ connected }: { connected: boolean }) {
    const audio = useWebAudio({ locale: 'en', uid: 'voice-labels', scope: 'settings', active: provider.id, client,
      providers: connected ? [provider] : [], insert: () => assert.fail('unexpected transcription') });
    return createElement(Fragment, null, audio.notice, audio.controls);
  }
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: class {} });
  t.after(() => {
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
  });
  let tree: any;
  await act(async () => { tree = create(createElement(Controls, { connected: true })); });
  t.after(() => { act(() => tree.unmount()); });
  await act(async () => { tree.root.findByProps({ 'aria-label': 'Realtime voice and settings' }).props.onClick(); });
  const output = () => tree.root.findAllByType('select').find((item: any) => item.props['aria-label'] === 'Read aloud');
  const description = () => tree.root.findByProps({ id: output().props['aria-describedby'] }).children.join('');
  assert.equal(output().props.value, 'automatic');
  assert.equal(description(), label + ' · ' + model);
  const choice = 'provider:' + provider.id;
  await act(async () => { output().props.onChange({ currentTarget: { value: choice } }); });
  assert.equal(output().parent.children[0].children.join(''), label + ' · ' + model);
  assert.equal(output().props['aria-describedby'], undefined);
  await act(async () => { tree.update(createElement(Controls, { connected: false })); });
  assert.equal(output().props.value, choice);
  assert.equal(description(), 'Unavailable');
  assert.equal(output().findAllByType('option').find((item: any) => item.props.value === choice).props.disabled, true);
  await act(async () => { output().props.onChange({ currentTarget: { value: 'automatic' } }); });
  assert.equal(output().props.value, 'automatic');
});
