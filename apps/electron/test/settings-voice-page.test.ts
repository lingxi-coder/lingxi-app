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
  withVoiceDeviceState,
  saveVoiceDraftIfUnchanged,
  voicePageModel,
  voicePreviewRequest,
  voiceSelectionFromValue,
  voiceSelectionOptionValue,
  voiceSnapshotCommand,
  voiceTrialError,
  voiceTrialFailureCode,
  watchVoiceSnapshot,
} from '../src/renderer/components/settings/pages/Voice';
import { recommendedVoiceModels, voiceModelMenu } from '../src/renderer/components/settings/pages/voiceModelRecommendations';
import { audioConfigurationDefaults, type AudioConfigurationV4 } from '../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot, validateNativeAudioCommand, type NativeAudioSnapshot } from '../src/shared/nativeAudio';
import { tr } from '../src/renderer/i18n/locale';
import { installTestLocale } from './test-locale';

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

function renderVoicePage(voice: AudioConfigurationV4, audioSnapshot: NativeAudioSnapshot, accounts?: Parameters<typeof voicePageModel>[2]) {
  const providerAccountSnapshot = accounts && { accounts: accounts.map(row => ({ ...row, enabled: true })), health: [] };
  const props = { bridge: { audioSnapshot, bootstrap: { settings: { voice }, providerAccountSnapshot } } } as ComponentProps<typeof Voice>;
  return renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) }, createElement(Voice, props)));
}

function codexSnapshot(profileId = 'openai-chatgpt') {
  return snapshot({
    sessionContext: { profileId, sessionId: 'test-session' },
    providerCapabilities: (['recognition', 'speech'] as const).map(kind => ({
      kind, profileId, providerId: 'openai', supported: false, readiness: 'unsupported', defaultModelId: null, modelIds: [],
    })),
    realtimeReadiness: { profileId, supported: true, ready: true, defaultModelId: 'gpt-live-1.1-codex', modelIds: ['gpt-live-1.1-codex'] },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

const idle = { dirty: false, showSaveBar: false, saving: false, adjustingRate: false, authorityChanged: false };

test('saved voice settings refresh Flow routing while unsaved edits use private cancellable probes', () => {
  const draft = prefs();
  draft.conversation.mode = 'realtime';
  const savedRequest = voiceSnapshotCommand(undefined, 'saved');
  assert.deepEqual(validateNativeAudioCommand(savedRequest), { type: 'get_snapshot' });
  const preview = voiceSnapshotCommand(draft, 'draft');
  assert.deepEqual(validateNativeAudioCommand(preview), {
    type: 'get_snapshot', configuration: draft, settingsProbeId: 'draft',
  });
});

test('the realtime picker requires both support and readiness like the Flow button', () => {
  const voice = prefs();
  voice.conversation.mode = 'realtime';
  const status = codexSnapshot();
  const suffix = tr('desktop_voice_realtime_suffix');
  assert.ok(!renderVoicePage(voice, status).includes(suffix));
  status.realtimeReadiness!.supported = false;
  assert.ok(renderVoicePage(voice, status).includes(suffix));
  status.realtimeReadiness = { supported: true, ready: false };
  assert.ok(renderVoicePage(voice, status).includes(suffix));
});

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

test('a draft reports quota before the full snapshot and ignores callbacks after a switch or completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const focus = new EventTarget();
  const applied: NativeAudioSnapshot[] = [];
  const probes: Array<(next: NativeAudioSnapshot) => void> = [];
  const first = deferred<NativeAudioSnapshot>();
  const second = deferred<NativeAudioSnapshot>();
  const watch = (response: Promise<NativeAudioSnapshot>) => watchVoiceSnapshot(
    focus, { ...idle, dirty: true, showSaveBar: true },
    (_, onPreview) => { probes.push(onPreview); return response; },
    value => applied.push(value), assert.fail,
  );
  const blocked = snapshot({ providerIssues: { recognition: 'quota_exhausted' } });
  const ready = snapshot();
  const dispose = watch(first.promise);
  t.mock.timers.tick(200);
  probes[0](blocked);
  assert.deepEqual(applied, [blocked]);
  dispose?.();
  const close = watch(second.promise);
  t.mock.timers.tick(200);
  probes[0](blocked);
  first.resolve(blocked);
  second.resolve(ready);
  await Promise.resolve();
  probes[1](blocked);
  close?.();
  assert.deepEqual(applied, [blocked, ready]);
  assert.equal(voiceTrialError(voiceTrialFailureCode({ kind: 'unavailable', message: 'Cloud audio quota exhausted' })),
    tr('desktop_flow_cloud_quota_exhausted'));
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

test('settings trials localize only the exact host HTTP 429 failure and discard provider messages', () => {
  const message = 'audio provider returned HTTP 429';
  const code = voiceTrialFailureCode({ kind: 'unavailable', message });
  for (const locale of testLocales) {
    const restore = installTestLocale(locale);
    try {
      const guidance = voiceTrialError(code);
      assert.equal(guidance, tr('desktop_audio_guide_quota_detail'));
      assert.match(guidance, /HTTP 429/);
      assert.ok(!guidance.includes(message));
      for (const detail of [message + ' private-canary', 'HTTP 429', 'audio provider returned HTTP 500']) {
        const fallback = voiceTrialFailureCode({ kind: 'unavailable', message: detail });
        assert.equal(fallback, 'unavailable');
        assert.equal(voiceTrialError(fallback), tr('audio_test_error'));
      }
      assert.equal(voiceTrialFailureCode({ kind: 'permission_denied', message }), 'permission_denied');
    } finally { restore(); }
  }
});

test('Codex Auth explains automatic and cloud audio in every locale while realtime stays independent', () => {
  const audioSnapshot = codexSnapshot();
  for (const locale of testLocales) {
    const restore = installTestLocale(locale);
    try {
      const voice = prefs();
      voice.conversation.mode = 'realtime';
      const automatic = renderVoicePage(voice, audioSnapshot);
      assert.ok(automatic.includes(tr('desktop_voice_codex_auto_recognition')), locale);
      assert.ok(automatic.includes(tr('desktop_voice_codex_auto_speech')), locale);
      assert.ok(!automatic.includes(tr('desktop_voice_automatic_hint')));
      assert.ok(automatic.includes(tr('audio_system_notice')));
      assert.ok(!automatic.includes(tr('audio_cloud_input_notice')));
      assert.ok(!automatic.includes(tr('audio_cloud_output_notice')));

      voice.recognition.source = voice.speech.source = 'provider';
      const cloud = renderVoicePage(voice, audioSnapshot);
      assert.ok(cloud.includes(tr('desktop_voice_codex_cloud_recognition')), locale);
      assert.ok(cloud.includes(tr('desktop_voice_codex_cloud_speech')), locale);
      assert.match(tr('desktop_voice_codex_cloud_recognition'), /API/);
      assert.match(tr('desktop_voice_codex_cloud_speech'), /API/);
      assert.ok(!cloud.includes(tr('desktop_voice_check_capability')));
      assert.ok(cloud.includes('gpt-live-1.1-codex'));
      assert.ok(cloud.includes(tr('settings_status_available')));
      assert.doesNotMatch(cloud, /desktop_voice_codex_/);
    } finally { restore(); }
  }
});

test('Codex Auth guidance follows the selected operation and profile only with explicit unsupported evidence', () => {
  const voice = prefs();
  const audioSnapshot = codexSnapshot();
  voice.recognition.cloud = { binding: 'explicit_profile', profileId: 'openai', modelId: null };
  audioSnapshot.providerCapabilities![1] = {
    ...audioSnapshot.providerCapabilities![1]!, supported: true, readiness: 'ready', modelIds: ['tts'], defaultModelId: 'tts',
  };
  const mixed = renderVoicePage(voice, audioSnapshot);
  assert.ok(mixed.includes(tr('desktop_voice_codex_auto_recognition')), 'automatic ignores the saved explicit account');
  assert.ok(!mixed.includes(tr('desktop_voice_codex_auto_speech')));
  assert.ok(mixed.includes(tr('desktop_voice_automatic_hint')));
  assert.ok(mixed.includes(tr('audio_cloud_output_notice')));

  voice.recognition.source = 'provider';
  assert.ok(!renderVoicePage(voice, audioSnapshot).includes(tr('desktop_voice_codex_cloud_recognition')));
  voice.recognition.cloud.profileId = 'openai-chatgpt';
  audioSnapshot.sessionContext!.profileId = 'openai';
  assert.ok(renderVoicePage(voice, audioSnapshot).includes(tr('desktop_voice_codex_cloud_recognition')));
  voice.recognition.cloud.binding = 'future-binding';
  assert.ok(!renderVoicePage(voice, audioSnapshot).includes(tr('desktop_voice_codex_cloud_recognition')));
  voice.recognition.cloud.binding = 'explicit_profile';

  for (const providerCapabilities of [[], [{ ...audioSnapshot.providerCapabilities![0]!, readiness: 'unreachable' as const }]]) {
    const unconfirmed = { ...audioSnapshot, providerCapabilities };
    assert.ok(!renderVoicePage(voice, unconfirmed).includes(tr('desktop_voice_codex_cloud_recognition')));
    unconfirmed.sessionContext = { profileId: 'openai-chatgpt', sessionId: 'test-session' };
    assert.ok(!renderVoicePage(prefs(), unconfirmed).includes(tr('desktop_voice_codex_auto_recognition')));
  }
});

const managedAccounts = [
  { accountId: 'aabbccdd-0000-4000-8000-000000000001', executionBindingId: 'openai' },
  { accountId: 'aabbccdd-0000-4000-8000-000000000002', executionBindingId: 'openai-chatgpt' },
] as const;

test('actual audio uses the executed account binding and only its prefix, even without the directory', () => {
  for (const kind of ['recognition', 'speech'] as const) {
    const audioSnapshot = codexSnapshot();
    audioSnapshot.executedRoute = {
      kind, source: 'provider', profileId: 'account.' + managedAccounts[0].accountId, providerId: 'openai',
      operationId: 'test', configurationRevision: 1, modelId: 'audio-model', voiceId: 'voice-id',
    };
    const actual = kind === 'recognition' ? 'actualRecognition' : 'actualSpeech';
    const label = voicePageModel(prefs(), audioSnapshot, managedAccounts)[actual];
    assert.ok(label.includes('OpenAI · aabbccdd · audio-model'));
    assert.equal(label.includes('voice-id'), kind === 'speech');
    const unknown = voicePageModel(prefs(), audioSnapshot)[actual];
    assert.ok(unknown.includes(' · aabbccdd · audio-model'));
    assert.doesNotMatch(unknown, /OpenAI|Codex Auth|account\.|aabbccdd-/);
    const html = renderVoicePage(prefs(), audioSnapshot, managedAccounts);
    assert.ok(html.includes(label));
    assert.doesNotMatch(html, /aabbccdd-/);
    audioSnapshot.executedRoute.profileId = 'account.custom-profile';
    assert.ok(voicePageModel(prefs(), audioSnapshot, managedAccounts)[actual].includes('account.custom-profile'));
  }
});

test('managed Codex Auth hints require the exact account and conclusive unsupported probe', () => {
  const voice = prefs();
  const oauth = 'account.' + managedAccounts[1].accountId;
  const api = 'account.' + managedAccounts[0].accountId;
  const audioSnapshot = codexSnapshot(oauth);
  const automatic = renderVoicePage(voice, audioSnapshot, managedAccounts);
  assert.ok(automatic.includes(tr('desktop_voice_codex_auto_recognition')));
  assert.ok(automatic.includes(tr('desktop_voice_codex_auto_speech')));
  assert.ok(!renderVoicePage(voice, codexSnapshot(api), managedAccounts).includes(tr('desktop_voice_codex_auto_recognition')));
  assert.ok(!renderVoicePage(voice, audioSnapshot).includes(tr('desktop_voice_codex_auto_recognition')));
  voice.recognition.source = voice.speech.source = 'provider';
  const following = renderVoicePage(voice, audioSnapshot, managedAccounts);
  assert.ok(following.includes(tr('desktop_voice_codex_cloud_recognition')));
  assert.ok(following.includes(tr('desktop_voice_codex_cloud_speech')));
  const unknown = renderVoicePage(voice, audioSnapshot);
  assert.ok(unknown.includes('aabbccdd'));
  assert.doesNotMatch(unknown, /aabbccdd-|Codex Auth/);

  voice.speech.cloud = { binding: 'explicit_profile', profileId: oauth, modelId: null };
  audioSnapshot.providerCatalog = [{ kind: 'speech', profileId: api, models: [] }];
  const explicit = renderVoicePage(voice, audioSnapshot, managedAccounts);
  assert.ok(explicit.includes(tr('desktop_voice_codex_cloud_speech')));
  assert.ok(explicit.includes('OpenAI · aabbccdd'));
  assert.match(explicit, /<option [^>]*selected[^>]*>Codex Auth · aabbccdd<\/option>/);
  assert.doesNotMatch(explicit, /aabbccdd-/);
  assert.equal(voice.speech.cloud.profileId, oauth);

  audioSnapshot.providerCapabilities![0] = {
    ...audioSnapshot.providerCapabilities![0]!, supported: true, readiness: 'ready', modelIds: ['asr'], defaultModelId: 'asr',
  };
  const available = renderVoicePage(prefs(), audioSnapshot, managedAccounts);
  assert.ok(available.includes('Codex Auth · aabbccdd · asr'));
  assert.ok(!available.includes(tr('desktop_voice_codex_auto_recognition')));
  assert.doesNotMatch(available, /aabbccdd-/);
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

test('cloud recommendations intersect each provider and operation with the announced catalog', () => {
  const cases: [string, 'recognition' | 'speech' | 'conversation', (string | null)[], (string | null)[]][] = [
    ['openai', 'recognition', ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-4o-mini-transcribe-2025-12-15', 'gpt-4o-transcribe-diarize', 'gpt-transcribe'], ['gpt-transcribe']],
    ['openai', 'speech', ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts-2025-12-15', 'gpt-4o-mini-tts'], ['gpt-4o-mini-tts']],
    ['openai', 'conversation', ['gpt-live-1', 'gpt-live-1.2', 'gpt-live-1.1-codex', 'gpt-realtime-2.1'], ['gpt-realtime-2.1', 'gpt-live-1.2']],
    ['openai', 'recognition', ['whisper-1'], []],
    ['minimax', 'speech', ['speech-2.6-hd', 'speech-01-hd', 'speech-2.8-turbo', 'speech-02-turbo', 'speech-2.8-hd'], ['speech-2.8-hd', 'speech-2.8-turbo']],
    ['minimax', 'recognition', ['asr-1.0'], ['asr-1.0']],
    ['google', 'speech', ['gemini-2.5-flash-lite-preview-tts', 'gemini-2.5-pro-tts', 'gemini-2.5-flash-tts', 'gemini-3.1-flash-tts-preview'],
      ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-tts', 'gemini-2.5-pro-tts']],
    ['google', 'speech', ['gemini-2.5-flash-lite-preview-tts', 'gemini-2.5-flash-tts'], ['gemini-2.5-flash-tts']],
    ['google', 'speech', ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'], ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']],
    ['google', 'conversation', ['gemini-live-duplex-1', 'gemini-3.8-live'], ['gemini-3.8-live', 'gemini-live-duplex-1']],
    ['xai', 'recognition', ['grok-voice-transcribe-1.0', 'grok-voice-transcribe-2.0'], ['grok-voice-transcribe-2.0']],
    ['xai', 'conversation', ['grok-voice-3.0', 'grok-voice-latest'], ['grok-voice-latest']],
    ['xai', 'speech', [null], [null]],
    ['qwen', 'conversation', ['qwen3.5-omni-plus-realtime', 'qwen3.5-omni-flash-realtime', 'qwen3.8-omni-flash-realtime'], ['qwen3.8-omni-flash-realtime']],
    ['zhipu', 'recognition', ['glm-asr-2512'], ['glm-asr-2512']],
    ['openrouter', 'speech', ['openai/tts-1', 'example/a-2025-12-15', 'a', 'b', 'b', 'c', 'd'], ['a', 'b', 'c']],
    ['__proto__', 'speech', ['custom-20251215', 'x', 'y', 'z', 'w'], ['x', 'y', 'z']],
  ];
  for (const [providerId, kind, modelIds, expected] of cases) {
    const result = recommendedVoiceModels({ providerId, kind, modelIds });
    assert.deepEqual(result, expected, providerId + ' ' + kind);
    assert.ok(result.length <= 3);
  }
  const codex = { providerId: 'openai', bindingId: 'openai-chatgpt', modelIds: ['gpt-live-1.1-codex', 'gpt-realtime-2.1', 'gpt-transcribe'] };
  assert.deepEqual(recommendedVoiceModels({ ...codex, kind: 'conversation' }), ['gpt-live-1.1-codex']);
  assert.deepEqual(recommendedVoiceModels({ ...codex, kind: 'recognition' }), []);
  assert.deepEqual(recommendedVoiceModels({ ...codex, kind: 'conversation', supported: false }), []);
});

function modelOptions(html: string, operation: string) {
  const label = tr('desktop_voice_model_a11y', operation);
  const select = Array.from(html.matchAll(/<select ([^>]*)>(.*?)<\/select>/gs)).find(match => match[1].includes(`aria-label="${label}"`));
  assert.ok(select, label);
  return Array.from(select[2].matchAll(/<option ([^>]*)>(.*?)<\/option>/gs))
    .filter(match => !match[1].includes('disabled')).map(match => match[2]);
}

function openAISnapshot() {
  const profileId = 'openai';
  return snapshot({
    sessionContext: { profileId, sessionId: 'test-session' },
    providerCapabilities: [
      { profileId, providerId: profileId, kind: 'recognition', supported: true, readiness: 'ready',
        defaultModelId: 'gpt-4o-mini-transcribe', modelIds: ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-transcribe'] },
      { profileId, providerId: profileId, kind: 'speech', supported: true, readiness: 'ready',
        defaultModelId: 'tts-1', modelIds: ['tts-1', 'gpt-4o-mini-tts'] },
    ],
    providerCatalog: [{ kind: 'speech', profileId, models: [
      { id: 'tts-1', voices: [{ id: 'legacy', label: 'Saved voice' }] },
      { id: 'gpt-4o-mini-tts', voices: [{ id: 'other', label: 'Other voice' }] },
    ] }],
    realtimeReadiness: { profileId, providerId: profileId, supported: true, ready: true, defaultModelId: 'gpt-realtime-2.1',
      modelIds: ['gpt-live-1.2', 'gpt-live-1', 'gpt-realtime-2.1'],
      models: [{ id: 'gpt-live-1.2', requiredInteraction: 'interruptible', voices: [] }] },
  });
}

test('old explicit and default models stay out of menus without migrating routes, voices or interaction modes', () => {
  const voice = prefs();
  voice.recognition.source = voice.speech.source = 'provider';
  voice.speech.cloud.modelId = 'tts-1';
  voice.speech.voice = { source: 'provider', id: 'legacy', profileId: 'openai', modelId: 'tts-1' };
  voice.conversation.mode = 'realtime';
  const original = structuredClone(voice);
  const settings = openAISnapshot();
  for (const locale of testLocales) {
    const restore = installTestLocale(locale);
    try {
      const html = renderVoicePage(voice, settings);
      assert.deepEqual(modelOptions(html, tr('desktop_voice_recognition')), ['gpt-transcribe']);
      assert.deepEqual(modelOptions(html, tr('audio_settings_output')), ['gpt-4o-mini-tts']);
      assert.deepEqual(modelOptions(html, tr('audio_conversation_section')), [
        tr('desktop_voice_provider_default') + ' · gpt-realtime-2.1', 'gpt-live-1.2 · ' + tr('audio_realtime_interruptible'),
      ]);
      assert.ok(html.includes(tr('desktop_voice_retained_model_hint')));
      assert.ok(html.includes('Saved voice'));
      assert.doesNotMatch(html, /Other voice|tts-1|gpt-4o-mini-transcribe|whisper-1|gpt-live-1[<"]/);
    } finally { restore(); }
  }
  const model = voicePageModel(voice, settings);
  assert.equal(model.recognitionRoute.effective?.modelId, 'gpt-4o-mini-transcribe');
  assert.equal(model.speechRoute.effective?.modelId, 'tts-1');
  assert.equal(model.speechRoute.effective?.voiceId, 'legacy');
  assert.deepEqual(voicePreviewRequest(voice).configuration, original);
  assert.deepEqual(voice, original);
});

test('a newly chosen cloud route cannot save a pending, hidden or echoed default, while existing selections remain editable', () => {
  const settings = openAISnapshot();
  const saved = prefs();
  saved.speech.source = 'provider';
  saved.speech.cloud.modelId = 'tts-1';
  const draft = structuredClone(saved);
  draft.recognition.source = 'provider';
  const menu = (kind: 'speech' | 'recognition' | 'conversation', confirmed = true) =>
    voiceModelMenu(kind, draft, saved, settings, id => id, confirmed);
  assert.equal(menu('recognition', false).needsSelection, true);
  assert.equal(menu('recognition').needsSelection, true);
  assert.equal(menu('speech').needsSelection, false);
  draft.recognition.cloud.modelId = 'gpt-transcribe';
  assert.equal(menu('recognition').needsSelection, false);
  settings.providerCapabilities![0]!.defaultModelId = 'gpt-transcribe';
  draft.recognition.cloud.modelId = null;
  assert.equal(menu('recognition', false).needsSelection, true, 'a previous probe echoes the manual model');
  assert.equal(menu('recognition').needsSelection, false);
  draft.speech.cloud.modelId = null;
  assert.equal(menu('speech').needsSelection, true);
  draft.speech.cloud.modelId = 'tts-1';
  draft.rate = 1.2;
  assert.equal(menu('speech', false).needsSelection, false);
  draft.speech.cloud.binding = 'explicit_profile';
  draft.speech.cloud.profileId = 'openai';
  assert.equal(menu('speech').needsSelection, true);
  draft.speech.cloud.binding = 'follow_session';
  assert.equal(menu('speech').needsSelection, false);
  draft.conversation.mode = 'realtime';
  draft.conversation.cloud = { binding: 'explicit_profile', profileId: 'openai-chatgpt', modelId: null };
  assert.deepEqual(menu('conversation').selectableModels, [], 'a stale realtime probe is for a different account');
  assert.equal(menu('conversation').needsSelection, true);
  draft.conversation.mode = 'agent';
  assert.equal(menu('conversation').needsSelection, false);
});

test('native speech without a model and dynamic menus keep their selection without adding a fourth default option', () => {
  const voice = prefs();
  voice.speech.source = 'provider';
  const settings = openAISnapshot();
  settings.providerCapabilities![1] = { ...settings.providerCapabilities![1]!, providerId: 'xai', defaultModelId: null, modelIds: [null] };
  assert.deepEqual(modelOptions(renderVoicePage(voice, settings), tr('audio_settings_output')), [tr('desktop_voice_native_model')]);
  settings.providerCapabilities![1] = { ...settings.providerCapabilities![1]!, providerId: 'openrouter', defaultModelId: 'four', modelIds: ['one', 'two', 'three', 'four'] };
  const html = renderVoicePage(voice, settings);
  assert.deepEqual(modelOptions(html, tr('audio_settings_output')), ['one', 'two', 'three']);
  assert.ok(!html.includes('four'));
});

test('cloud model and voice have independent, wrapping labels and separate trial actions', () => {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  const model = 'long-custom-transcription-model-with-a-version-suffix';
  const audioSnapshot = snapshot({
    sessionContext: { sessionId: 'test-session', profileId: 'custom-audio' },
    providerCapabilities: [{
      kind: 'recognition', profileId: 'custom-audio', providerId: 'custom-audio',
      supported: true, readiness: 'ready', defaultModelId: model, modelIds: [model],
    }],
  });
  const props = { bridge: { audioSnapshot, bootstrap: { settings: { voice } } } } as ComponentProps<typeof Voice>;
  const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(true) },
    createElement(Voice, props)));
  const displayed = Array.from(html.matchAll(/class="voice-picker"><span aria-hidden="true">([^<]+)<\/span>/g), match => match[1]);
  assert.ok(displayed.includes(tr('desktop_voice_provider_default') + ' · ' + model));
  assert.ok(displayed.includes(tr('desktop_voice_automatic_voice')));
  assert.ok(html.includes('custom-audio'));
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

test('voice settings show two accounts on one binding, preserve the selected key and show quota', () => {
  const voice = prefs();
  voice.recognition.source = 'provider';
  voice.recognition.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const accounts = ['A', 'B'].map(accountId => ({ accountId, enabled: true, displayName: 'Studio ' + accountId,
    credentialRef: {storeScope:'s'}, executionBindingId: 'openai' }));
  const props = { bridge: { audioSnapshot: snapshot({providerIssues: {recognition:'quota_exhausted'}}),
    bootstrap: { settings: {voice}, providerAccountSnapshot: {storeScope:'s', accounts} } } } as ComponentProps<typeof Voice>;
  const html = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(true) }, createElement(Voice, props)));
  assert.match(html, /value="account.A"/);
  assert.match(html, /value="account.B" selected=""/);
  assert.ok(html.includes('Studio A') && html.includes('Studio B'));
  assert.ok(html.includes(tr('desktop_flow_cloud_quota_exhausted')));
});

test('a selected empty account is flagged before IPC while siblings, expired limits and new credentials are unaffected', () => {
  const voice = audioConfigurationDefaults();
  voice.recognition.source = 'provider';
  voice.recognition.cloud = { binding: 'explicit_profile', profileId: 'account.B', modelId: null };
  const accounts = ['A', 'B'].map(accountId => ({ accountId, enabled: true, displayName: 'Studio ' + accountId,
    credentialRef: { storeScope: 's' }, executionBindingId: 'openai', identityGeneration: 1 }));
  const health = [{ accountId: 'B', identityGeneration: 1, status: 'quota_exhausted', cooldownUntilMs: Date.now() + 60000 }];
  const render = (id: string, scope?: string) => {
    voice.recognition.cloud = { binding: scope ? 'follow_session' : 'explicit_profile', profileId: scope ? null : id, modelId: null };
    const props = { bridge: { audioSnapshot: snapshot({ providerCapabilities: [],
      sessionContext: { sessionId: 'voice', profileId: 'openai', accountScope: scope } }),
      bootstrap: { settings: { voice }, providerAccountSnapshot: { storeScope: 's', accounts, health } } } } as ComponentProps<typeof Voice>;
    return renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(true) }, createElement(Voice, props)))
      .includes(tr('desktop_flow_cloud_quota_exhausted'));
  };
  assert.equal(render('account.B'), true);
  assert.equal(render('account.A'), false);
  assert.equal(render('openai'), false);
  assert.equal(render('openai', JSON.stringify({ store_scope: 's', account_id: 'B', identity_generation: 1 })), true);
  assert.equal(render('openai', JSON.stringify({ store_scope: 'other', account_id: 'B', identity_generation: 1 })), false);
  accounts[1].identityGeneration++;
  assert.equal(render('account.B'), false);
  accounts[1].identityGeneration--;
  health[0].cooldownUntilMs = Date.now() - 1;
  assert.equal(render('account.B'), false);
});

test('device authorization, playback or model updates cannot replace an unsaved account preview', () => {
  for (const blocked of ['A', 'B']) {
    const state = (account: string): NativeAudioSnapshot => ({
      ...defaultNativeAudioSnapshot(),
      providerIssues: blocked === account ? { speech: 'quota_exhausted' } : {},
      quotaScopes: blocked === account ? { speech: account } : {},
      realtimeReadiness: { profileId: account, ready: account !== blocked, supported: true },
      providerCatalog: [{ kind: 'speech', profileId: account, models: [] }],
    });
    const device = state('A');
    device.permissions.microphone = 'granted';
    const merged = withVoiceDeviceState(state('B'), device);
    assert.equal(merged.permissions.microphone, 'granted');
    assert.equal(merged.providerCatalog?.[0].profileId, 'B');
    assert.equal(merged.realtimeReadiness?.profileId, 'B');
    assert.equal(merged.providerIssues?.speech, blocked === 'B' ? 'quota_exhausted' : undefined);
    assert.equal(merged.quotaScopes?.speech, blocked === 'B' ? 'B' : undefined);
  }
});
