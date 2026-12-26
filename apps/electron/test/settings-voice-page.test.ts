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
