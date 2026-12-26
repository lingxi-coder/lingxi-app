import React, { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import { before as beforeLocale } from 'node:test';
import { loadLocaleCatalog, DESKTOP_LOCALES as testLocales } from '../src/renderer/i18n/locale';
beforeLocale(async () => { await Promise.all(testLocales.map(loadLocaleCatalog)); });
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  Voice,
  saveVoiceDraftIfUnchanged,
  voicePageModel,
  voicePreviewRequest,
  voiceSelectionFromValue,
  voiceSelectionOptionValue,
  voiceTrialError,
  watchVoiceSnapshot,
} from '../src/renderer/components/settings/pages/Voice';
import { audioConfigurationDefaults, type AudioConfigurationV4 } from '../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot, type NativeAudioSnapshot } from '../src/shared/nativeAudio';
import { tr } from '../src/renderer/i18n/locale';

Object.assign(globalThis, { React });

function prefs(overrides: Partial<AudioConfigurationV4> = {}): AudioConfigurationV4 {
  return { ...audioConfigurationDefaults(), ...overrides };
}

function snapshot(overrides: Partial<NativeAudioSnapshot> = {}): NativeAudioSnapshot {
  return {
    ...defaultNativeAudioSnapshot(),
    helper: { state: 'running' },
    permissions: { microphone: 'granted', speech: 'authorized' },
    localeTag: 'zh-CN',
    recognizerAvailable: true,
    voices: [{
      id: 'system:com.apple.voice.compact.zh-CN.Tingting', label: 'Tingting', languageTag: 'zh-CN',
      source: 'system', familyId: 'system', isDefault: true,
    }],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

const idle = { dirty: false, showSaveBar: false, saving: false, adjustingRate: false, authorityChanged: false };

test('rate gestures suspend draft probes through autosave and leave committed refresh to the bridge', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const focus = new EventTarget();
  let requests = 0;
  const watch = (state: typeof idle) => watchVoiceSnapshot(focus, state, async () => {
    requests++;
    return snapshot();
  }, () => {}, assert.fail);
  for (let change = 0; change < 25; change++) {
    const dispose = watch({ ...idle, dirty: true, adjustingRate: true });
    focus.dispatchEvent(new Event('focus'));
    t.mock.timers.tick(250);
    dispose?.();
  }
  for (const state of [{ ...idle, dirty: true }, { ...idle, dirty: true, saving: true }, idle]) {
    const dispose = watch(state);
    t.mock.timers.tick(500);
    dispose?.();
  }
  assert.equal(requests, 0);
  const dispose = watch({ ...idle, authorityChanged: true });
  t.mock.timers.tick(1);
  focus.dispatchEvent(new Event('focus'));
  assert.equal(requests, 1, 'an account refresh in flight absorbs a focus event');
  await Promise.resolve();
  focus.dispatchEvent(new Event('focus'));
  assert.equal(requests, 2, 'later focus can still recheck permission changes');
  dispose?.();
});

test('continuous grouped edits issue one latest draft request and ignore a late result after navigation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const focus = new EventTarget();
  const response = deferred<NativeAudioSnapshot>();
  const submitted: number[] = [];
  const applied: NativeAudioSnapshot[] = [];
  let dispose: (() => void) | undefined;
  for (let edit = 0; edit < 25; edit++) {
    dispose?.();
    dispose = watchVoiceSnapshot(focus, { ...idle, dirty: true, showSaveBar: true },
      () => { submitted.push(edit); return response.promise; }, value => applied.push(value), assert.fail);
    t.mock.timers.tick(50);
  }
  assert.deepEqual(submitted, []);
  t.mock.timers.tick(200);
  assert.deepEqual(submitted, [24]);
  dispose?.();
  response.resolve(snapshot());
  await Promise.resolve();
  assert.deepEqual(applied, []);
  focus.dispatchEvent(new Event('focus'));
  assert.deepEqual(submitted, [24]);
});

test('explicit discard rechecks saved settings once even after a focus refresh during an edit or conflict', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const focus = new EventTarget();
  const oldBridge = snapshot({ permissions: { microphone: 'denied', speech: 'denied' } });
  const updated = snapshot();
  const saved = snapshot({ recognizerAvailable: false });
  let current = oldBridge;
  let reads = 0;
  const apply = (value: NativeAudioSnapshot) => { current = value; };
  const edit = watchVoiceSnapshot(focus, { ...idle, dirty: true, showSaveBar: true },
    async () => updated, apply, assert.fail);
  focus.dispatchEvent(new Event('focus'));
  await Promise.resolve();
  assert.equal(current, updated);
  edit?.();
  const clean = watchVoiceSnapshot(focus, { ...idle, authorityChanged: true },
    async () => { reads++; return saved; }, apply, assert.fail);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(current, saved);
  assert.equal(current.permissions.microphone, 'granted');
  clean?.();

  // Static rendering doesn't run component effects. Check that both discard
  // actions invalidate the key and don't overwrite newer permissions on click.
  const source = readFileSync(new URL('../src/renderer/components/settings/pages/Voice.tsx', import.meta.url), 'utf8');
  const discard = source.slice(source.indexOf('const discardDraft ='), source.indexOf('const updateDraft ='));
  assert.match(source, /onClick=\{discardDraft\}/);
  assert.match(discard, /lastAuthority\.current = null/);
  assert.match(discard, /setRateInput\(null\)/);
  assert.match(discard, /\.\.\.snapshotFromBridge, permissions: current\.permissions/);
});

test('cleanup cancels only the outstanding settings probe and suppresses its late response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const focus = new EventTarget();
  const ids: string[] = [];
  const cancelled: string[] = [];
  const applied: NativeAudioSnapshot[] = [];
  const response = deferred<NativeAudioSnapshot>();
  const watch = () => watchVoiceSnapshot(focus, { ...idle, authorityChanged: true }, id => {
    ids.push(id);
    return ids.length === 1 ? Promise.resolve(snapshot()) : response.promise;
  }, value => applied.push(value), assert.fail, id => cancelled.push(id));
  watch()?.(); // unmounted before the timer ever fires
  const first = watch();
  t.mock.timers.tick(1);
  await Promise.resolve();
  first?.();
  assert.deepEqual(cancelled, []);
  const next = watch();
  t.mock.timers.tick(1);
  focus.dispatchEvent(new Event('focus'));
  next?.();
  next?.();
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.match(ids[1], /^[a-f\d-]{36}$/);
  assert.deepEqual(cancelled, [ids[1]]);
  response.resolve(snapshot());
  await Promise.resolve();
  assert.equal(applied.length, 1);
});

test('preview timeout is localized, distinguished from cancellation and never renders raw provider text', () => {
  const message = voiceTrialError('preview_timeout');
  assert.ok(message.includes(tr('chat_status_timed_out')));
  assert.ok(message.includes(tr('settings_cu_seconds_fmt', 30)));
  assert.notEqual(message, voiceTrialError('cancelled'));
  assert.equal(voiceTrialError('provider secret'), tr('audio_test_error'));
});

test('automatic recognition preview resolves the available system backend and locale', () => {
  const model = voicePageModel(prefs(), snapshot({
    recognition: { requestedSource: 'automatic', effectiveBackend: 'apple', effectiveLanguage: 'zh-CN', detail: 'ready' },
  }));
  assert.equal(model.recognitionRoute.effective?.source, 'system');
  assert.equal(model.recognitionRoute.effective?.modelId, null);
  assert.ok(model.actualRecognition.includes(tr('desktop_voice_system_recognition')));
});

test('voice preview speaks the selected audio language even when the interface differs', () => {
  const examples = [
    ['zh-CN', /语音试听/], ['zh-TW', /語音試聽/], ['en-US', /voice preview/],
    ['ja-JP', /音声プレビュー/], ['ko-KR', /음성 미리듣기/],
  ] as const;
  for (const [language, expected] of examples) {
    const request = voicePreviewRequest(prefs({ language }));
    assert.equal(request.operation.language, language);
    assert.match(request.operation.text, expected);
  }
});

test('independent explicit offline sources report missing models without falling back to system', () => {
  const model = voicePageModel(prefs({
    recognition: { source: 'offline', offlineModelId: 'sherpa.moonshine-tiny-en' },
    speech: { source: 'offline', offlineModelId: 'sherpa.melo-zh-en', voice: { source: 'offline', modelId: 'sherpa.melo-zh-en', id: 'ghost' } },
  }), snapshot());
  assert.equal(model.recognitionRoute.status, 'unavailable');
  assert.equal(model.recognitionRoute.effective, null);
  assert.equal(model.speechRoute.status, 'unavailable');
  assert.equal(model.speechRoute.effective, null);
  assert.ok(model.notices.includes(tr('desktop_voice_recognition_unavailable', model.recognitionRoute.reason)));
  assert.ok(model.notices.includes(tr('desktop_voice_speech_unavailable', model.speechRoute.reason)));
});

test('voice page shows requested, preview, and actual speech independently', () => {
  const config = prefs({
    speech: { source: 'system', offlineModelId: null, voice: { source: 'system', id: 'com.apple.voice.compact.zh-CN.Tingting' } },
    rate: 1.5,
    autoPlayReplies: true,
  });
  const model = voicePageModel(config, snapshot({
    activity: 'speaking',
    playback: { effectiveVoiceId: 'system:com.apple.voice.compact.zh-CN.Tingting', effectiveVoiceLabel: 'Tingting' },
  }));
  assert.equal(model.speechRoute.requested.voice?.id, 'com.apple.voice.compact.zh-CN.Tingting');
  assert.equal(model.speechRoute.effective?.voiceId, 'com.apple.voice.compact.zh-CN.Tingting');
  assert.equal(model.actualSpeech, 'Tingting');
  assert.equal(config.rate, 1.5);
  assert.equal(config.autoPlayReplies, true);
});

test('offline voice selection value matches the Sherpa catalog option and round-trips', () => {
  const modelId = 'sherpa.melo-zh-en';
  const voiceId = 'ZH-Female-1';
  const voice = { source: 'offline' as const, modelId, id: voiceId };
  const catalogVoice = {
    id: `sherpa:${modelId}:${voiceId}`,
    label: '中文女声',
    languageTag: 'zh-CN',
    source: 'sherpa' as const,
    familyId: modelId,
  };

  const value = voiceSelectionOptionValue(voice);

  assert.equal(value, catalogVoice.id);
  assert.deepEqual(voiceSelectionFromValue(value, [catalogVoice]), voice);
});

test('a voice save leaves later edits dirty until they are saved too', async () => {
  const saveResponse = deferred<void>();
  const submitted = prefs({ rate: 1.1 });
  let editRevision = 4;
  let persisted: AudioConfigurationV4 | null = null;
  const saving = saveVoiceDraftIfUnchanged(
    submitted,
    4,
    () => editRevision,
    async (configuration) => {
      persisted = configuration;
      await saveResponse.promise;
    },
  );

  editRevision += 1;
  saveResponse.resolve();

  assert.equal(await saving, false);
  assert.equal(persisted, submitted);
  assert.equal(editRevision, 5);
});

test('a system voice name is unavailable even when the catalog has a matching display label', () => {
  const saved = prefs({
    speech: { source: 'system', offlineModelId: null, voice: { source: 'system', id: 'Tingting' } },
  });

  const model = voicePageModel(saved, snapshot());

  assert.equal(model.speechRoute.status, 'unavailable');
  assert.equal(model.speechRoute.reason, 'systemVoiceUnknown');
  assert.equal(model.displayConfiguration.speech.voice?.id, 'Tingting');
  assert.deepEqual(saved.speech.voice, { source: 'system', id: 'Tingting' });
});

test('ambiguous legacy system voice names remain unresolved instead of selecting an arbitrary voice', () => {
  const saved = prefs({
    speech: { source: 'system', offlineModelId: null, voice: { source: 'system', id: 'Tingting' } },
  });
  const model = voicePageModel(saved, snapshot({
    voices: [
      { id: 'system:com.apple.voice.compact.zh-CN.Tingting', label: 'Tingting', languageTag: 'zh-CN', source: 'system', familyId: 'system' },
      { id: 'system:com.apple.voice.compact.zh-TW.Tingting', label: 'Tingting', languageTag: 'zh-TW', source: 'system', familyId: 'system' },
    ],
  }));

  assert.equal(model.displayConfiguration.speech.voice?.id, 'Tingting');
  assert.equal(model.speechRoute.status, 'unavailable');
});

test('voice preview carries the unsaved speech source, model, and selected voice', () => {
  const draft = prefs({
    language: 'zh-CN',
    rate: 1.35,
    speech: {
      source: 'offline',
      offlineModelId: 'sherpa.melo-zh-en',
      voice: { source: 'offline', modelId: 'sherpa.melo-zh-en', id: 'ZH-Female-1' },
    },
  });

  const request = voicePreviewRequest(draft, 'en-US');

  assert.deepEqual(request.configuration, draft);
  assert.equal(request.operation.type, 'speak');
  assert.equal(request.operation.language, 'zh-CN');
  assert.equal(request.operation.rate, 1.35);
  assert.equal(request.operation.voice, 'sherpa:sherpa.melo-zh-en:ZH-Female-1');
});

test('voice preview carries an unsaved offline route when no specific voice is selected', () => {
  const draft = prefs({ speech: { source: 'offline', offlineModelId: 'sherpa.melo-zh-en', voice: null } });

  const request = voicePreviewRequest(draft, 'en-US');

  assert.equal(request.operation.voice, undefined);
  assert.deepEqual(request.configuration.speech, draft.speech);
});

test('the page saves explicit v4 preferences and executes model/audio work through host routes', () => {
  const source = readFileSync(new URL('../src/renderer/components/settings/pages/Voice.tsx', import.meta.url), 'utf8');
  for (const command of ['install_model', 'cancel_model', 'remove_model', 'request_authorization']) assert.match(source, new RegExp(command));
  assert.match(source, /audioExecute/);
  assert.match(source, /audioExecute\(operation, undefined, configurationOverride, 'settings'\)/);
  assert.match(source, /voicePreviewRequest\(displayDraft, snapshot\.localeTag/);
  assert.match(source, /voiceSelectionOptionValue\(displayDraft\.speech\.voice, displayDraft\.speech\.offlineModelId\)/);
  assert.match(source, /saveVoiceDraftIfUnchanged\(/);
  assert.match(source, /draftEditRevision\.current \+= 1/);
  assert.match(source, /if \(unchanged\) setDirty\(false\)/);
  assert.match(source, /voiceRevision/);
  assert.match(source, /catch \(cause\)/);
  assert.match(source, /bridge\.setVoicePreferences\(configuration,/);
  assert.match(source, /desktop_voice_save/);
  assert.match(source, /desktop_voice_actual/);
  assert.doesNotMatch(source, /speechSynthesis|navigator\.mediaDevices/);
});


test('provider preview preserves an incompatible saved local rate for host admission instead of silently resetting it', () => {
  const draft = audioConfigurationDefaults();
  draft.rate = 1.35;
  draft.speech.source = 'provider';
  const request = voicePreviewRequest(draft, 'en-US');
  assert.equal(request.operation.rate, 1.35);
  assert.equal(request.configuration.rate, 1.35);
  assert.equal(draft.rate, 1.35);
});

test('rendering installed models never prompts for removal, even while in use', () => {
  const installed = voicePageModel(prefs(), snapshot()).models[0]!;
  for (const activeModelReferenceCount of [0, 1]) {
    const audioSnapshot = snapshot({
      activeModelReferenceCount,
      models: [{ modelId: installed.modelId, state: { type: 'ready' } }],
    });
    const props = { bridge: { audioSnapshot } } as ComponentProps<typeof Voice>;
    const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(true) },
      createElement(Voice, props)));
    assert.ok(html.includes(installed.displayName));
  }
});

test('voice controls expose the current rate, autoplay state and one automatic routing notice', () => {
  for (const autoPlayReplies of [true, false]) {
    const voice = prefs({ rate: 1.25, autoPlayReplies });
    const props = { bridge: { audioSnapshot: snapshot(), bootstrap: { settings: { voice } } } } as ComponentProps<typeof Voice>;
    const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) },
      createElement(Voice, props)));
    assert.match(html, /aria-valuetext="1.25×"/);
    assert.match(html, new RegExp(`role="switch"[^>]*aria-checked="${autoPlayReplies}"`));
    assert.equal(html.match(/class="voice-notice"/g)?.length, 1);
    assert.doesNotMatch(html, /class="voice-save"/);
  }
});

test('the Now override is opt-in and exclusive to Agent conversations', () => {
  for (const mode of ['agent', 'realtime'] as const) {
    for (const voiceFlowUseNow of [true, false, undefined]) {
      const voice = prefs();
      voice.conversation.mode = mode;
      const props = { bridge: { audioSnapshot: snapshot(), bootstrap: { settings: { voice, voiceFlowUseNow } } } } as ComponentProps<typeof Voice>;
      const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) }, createElement(Voice, props)));
      const label = tr('desktop_voice_flow_use_now');
      assert.equal(html.includes(label), mode === 'agent');
      if (mode === 'agent') assert.ok(html.includes(`aria-checked="${!!voiceFlowUseNow}" aria-label="${label}"`));
    }
  }
});

test('cloud model and voice have independent, wrapping labels and separate trial actions', () => {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  const model = 'long-custom-transcription-model-with-a-version-suffix';
  const audioSnapshot = snapshot({
    sessionContext: { sessionId: 'test-session', profileId: 'openai-chatgpt' },
    providerCapabilities: [{
      kind: 'recognition', profileId: 'openai-chatgpt', providerId: 'openai',
      supported: true, readiness: 'ready', defaultModelId: model, modelIds: [model],
    }],
  });
  const props = { bridge: { audioSnapshot, bootstrap: { settings: { voice } } } } as ComponentProps<typeof Voice>;
  const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(true) },
    createElement(Voice, props)));
  const displayed = Array.from(html.matchAll(/class="voice-picker"><span aria-hidden="true">([^<]+)<\/span>/g), match => match[1]);
  assert.ok(displayed.includes(tr('desktop_voice_provider_default') + ' · ' + model));
  assert.ok(displayed.includes(tr('desktop_voice_automatic_voice')));
  assert.ok(html.includes('Codex Auth'));
  assert.ok(html.includes(tr('audio_cloud_input_notice')));
  assert.equal(html.match(/class="voice-trial"/g)?.length, 2);
  assert.equal(html.match(/class="voice-notice"/g)?.length, 1);
});

test('preserved unknown selections agree with the native menu and show actionable setup details', () => {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  voice.recognition.cloud.binding = 'future-binding';
  voice.conversation.mode = 'future-mode';
  const props = { bridge: { audioSnapshot: snapshot(), bootstrap: { settings: { voice } } } } as ComponentProps<typeof Voice>;
  const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) },
    createElement(Voice, props)));

  for (const value of ['future-binding', 'future-mode']) {
    assert.ok(html.includes(`aria-hidden="true">${value}</span>`));
    assert.match(html, new RegExp(`<option (?=[^>]*value="${value}")(?=[^>]*disabled)(?=[^>]*selected)[^>]*>${value}</option>`));
  }
  assert.ok(html.includes(tr('audio_configuration_required')));
});

test('custom account IDs remain text even when they match object property names', () => {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  const audioSnapshot = snapshot({ sessionContext: { sessionId: 'test-session', profileId: '__proto__' } });
  const props = { bridge: { audioSnapshot, bootstrap: { settings: { voice } } } } as ComponentProps<typeof Voice>;
  const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) },
    createElement(Voice, props)));
  assert.ok(html.includes('__proto__'));
  assert.ok(html.includes(tr('audio_operation_unsupported')));
});
