import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedAudioGuidance, audioFeatureGate, audioConversationGate, canStartAudio, voiceStateAfterAudioFailure, audioSetupGuidance } from '../src/renderer/audio/audioFeatureGate';
import { audioConfigurationDefaults } from '../src/shared/generatedAudioConfiguration';
import { defaultNativeAudioSnapshot } from '../src/shared/nativeAudio';
import { tr } from '../src/renderer/i18n/locale';

test('unsupported device operations keep the setup action reachable', () => {
  const configuration = audioConfigurationDefaults();
  assert.deepEqual(audioFeatureGate(configuration, defaultNativeAudioSnapshot(), 'listen'), { visible: true, ready: false, reason: tr('audio_operation_unsupported'), reasonCode: 'unsupported' });
  assert.equal(configuration.recognition.source, 'automatic');
});

test('recoverable microphone permission keeps input visible and supplies an action reason', () => {
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities!.supported_operations = ['listen'];
  snapshot.permissions.microphone = 'prompt';
  snapshot.permissions.speech = 'authorized';
  snapshot.recognizerAvailable = true;
  const gate = audioFeatureGate(audioConfigurationDefaults(), snapshot, 'listen');
  assert.equal(gate.visible, true);
  assert.equal(gate.ready, false);
  assert.equal(gate.reason, tr('desktop_audio_gate_microphone'));
  assert.equal(gate.reasonCode, 'permission_required');
  assert.equal(canStartAudio(gate), true);
});

test('first click can request microphone and system speech, together or separately', () => {
  const config = audioConfigurationDefaults();
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities!.supported_operations = ['listen', 'speak'];
  snapshot.capabilities!.readiness = [{ operation: 'listen', state: 'needs_permission' }];
  snapshot.voices = [{ id: 'v', label: 'Voice', languageTag: 'en-US', source: 'system', familyId: 'fixture' }];
  for (const microphone of ['prompt', 'granted'] as const) {
    snapshot.permissions = { microphone, speech: 'not_determined' };
    assert.equal(canStartAudio(audioFeatureGate(config, snapshot, 'listen')), true);
    assert.equal(canStartAudio(audioConversationGate(config, snapshot)), true);
  }
  snapshot.voices = [];
  assert.equal(canStartAudio(audioConversationGate(config, snapshot)), false, 'voice chat still needs usable output');
  snapshot.capabilities!.readiness = [{ operation: 'listen', state: 'busy' }];
  assert.equal(canStartAudio(audioFeatureGate(config, snapshot, 'listen')), false);
  snapshot.capabilities!.readiness = [{ operation: 'listen', state: 'needs_permission' }];
  config.recognition.source = 'offline';
  snapshot.permissions.microphone = 'prompt';
  assert.equal(canStartAudio(audioFeatureGate(config, snapshot, 'listen')), false, 'no offline model installed');
});

test('denied permissions keep the settings action and never start a second prompt', () => {
  const config = audioConfigurationDefaults();
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities!.supported_operations = ['listen'];
  for (const permissions of [
    { microphone: 'denied', speech: 'not_determined' },
    { microphone: 'granted', speech: 'denied' },
    { microphone: 'prompt', speech: 'restricted' },
  ] as const) {
    snapshot.permissions = permissions;
    const gate = audioFeatureGate(config, snapshot, 'listen');
    assert.equal(canStartAudio(gate), false);
    assert.equal(gate.reasonCode, 'permission_denied');
  }
});

test('unavailable explicit provider stays clickable without starting native recognition', () => {
  const config = audioConfigurationDefaults();
  config.recognition.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.sessionContext = { sessionId: 's', profileId: 'custom-openai' };
  snapshot.providerCapabilities = [{ profileId: 'custom-openai', providerId: 'openai', kind: 'recognition', supported: false, readiness: 'unsupported', defaultModelId: null, modelIds: [] }];
  const gate = audioFeatureGate(config, snapshot, 'listen');
  assert.equal(gate.visible, true);
  assert.equal(canStartAudio(gate), false);
  let refresh = 0;
  assert.equal(blockedAudioGuidance(gate, async () => ++refresh)?.descriptionKey, 'audio_guide_configuration_detail');
  assert.equal(refresh, 1);
});

test('unreachable provider remains visible with configuration feedback and realtime never infers readiness', () => {
  const config = audioConfigurationDefaults();
  config.speech.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.sessionContext = { sessionId: 's', profileId: 'p' };
  snapshot.providerCapabilities = [{ profileId: 'p', providerId: 'openai', kind: 'speech', supported: true, readiness: 'unreachable', defaultModelId: 'tts', modelIds: ['tts'] }];
  assert.equal(audioFeatureGate(config, snapshot, 'speak').visible, true);
  assert.equal(audioFeatureGate(config, snapshot, 'speak').reason, tr('desktop_audio_gate_unavailable'));
  assert.equal(audioFeatureGate(config, snapshot, 'speak').reasonCode, 'providerUnreachable');
  config.conversation.mode = 'realtime';
  const gate = audioConversationGate(config, snapshot);
  assert.equal(gate.visible, true);
  assert.equal(gate.ready, false);
  assert.equal(blockedAudioGuidance(gate, async () => undefined)?.descriptionKey, 'audio_realtime_unavailable');
});

test('temporary foreground and service failures allow a later normal retry', () => {
  assert.equal(voiceStateAfterAudioFailure('unavailable'), 'idle');
  assert.equal(voiceStateAfterAudioFailure('busy'), 'idle');
  assert.equal(voiceStateAfterAudioFailure('unsupported'), 'unsupported');
  assert.equal(voiceStateAfterAudioFailure('permission_denied'), 'denied');
});

test('current language readiness overrides a stale available recognizer snapshot', () => {
  const config = audioConfigurationDefaults();
  config.language = 'zh-CN';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.capabilities!.supported_operations = ['listen'];
  snapshot.capabilities!.readiness = [{ operation: 'listen', state: 'unavailable' }];
  snapshot.permissions.microphone = 'granted';
  snapshot.permissions.speech = 'authorized';
  snapshot.recognizerAvailable = true;
  const gate = audioFeatureGate(config, snapshot, 'listen');
  assert.equal(gate.ready, false);
  assert.equal(gate.reason, tr('desktop_audio_gate_unavailable'));
  assert.equal(gate.reasonCode, 'systemUnavailable');
  assert.equal(audioSetupGuidance('unavailable', gate.reasonCode)?.titleKey, 'audio_guide_configuration_title');
});

test('audio guidance distinguishes configuration, permissions, quota and retryable input failures', () => {
  assert.equal(audioSetupGuidance('cancelled'), null);
  assert.equal(audioSetupGuidance('unsupported')!.description, tr('desktop_audio_guide_unsupported_detail'));
  assert.equal(audioSetupGuidance('permission_denied')!.titleKey, 'audio_guide_permission_title');
  assert.equal(audioSetupGuidance('unavailable', 'systemUnavailable')!.titleKey, 'audio_guide_configuration_title');
  assert.equal(audioSetupGuidance('unavailable', 'No speech detected')!.descriptionKey, 'desktop_audio_guide_no_speech_detail');
  assert.equal(audioSetupGuidance('unavailable', 'audio provider returned HTTP 429')!.titleKey, 'desktop_flow_cloud_rate_limited');
  assert.doesNotMatch(JSON.stringify(audioSetupGuidance('unavailable', 'private-canary request identifier')), /private-canary/);
});

test('a supported provider recognizer uses native capture readiness independently of Apple Speech', () => {
  const config = audioConfigurationDefaults();
  config.recognition.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.permissions.microphone = 'granted';
  snapshot.capabilities!.supported_operations = ['record', 'listen'];
  snapshot.capabilities!.readiness = [{ operation: 'record', state: 'ready' }, { operation: 'listen', state: 'unavailable' }];
  snapshot.sessionContext = { sessionId: 's', profileId: 'p' };
  snapshot.providerCapabilities = [{ profileId: 'p', providerId: 'openai', kind: 'recognition', supported: true, readiness: 'ready', defaultModelId: 'stt', modelIds: ['stt'] }];
  assert.equal(audioFeatureGate(config, snapshot, 'listen').ready, true);
  snapshot.permissions = { microphone: 'prompt', speech: 'denied' };
  snapshot.capabilities!.readiness = [{ operation: 'record', state: 'needs_permission' }];
  assert.equal(canStartAudio(audioFeatureGate(config, snapshot, 'listen')), true);
});

test('automatic provider audio requires recording permission but bypasses system STT and TTS readiness', () => {
  const config = audioConfigurationDefaults();
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.sessionContext = { sessionId: 's', profileId: 'chosen' };
  snapshot.capabilities!.supported_operations = ['record'];
  snapshot.capabilities!.readiness = [{ operation: 'record', state: 'ready' }];
  snapshot.permissions = { microphone: 'granted', speech: 'denied' };
  snapshot.providerCapabilities = (['recognition', 'speech'] as const).map(kind => ({
    profileId: 'chosen', providerId: 'sample', kind, supported: true, readiness: 'ready', defaultModelId: kind, modelIds: [kind],
  }));
  assert.equal(audioConversationGate(config, snapshot).ready, true);
  snapshot.capabilities!.supported_operations = [];
  const missingDevice = audioFeatureGate(config, snapshot, 'listen');
  assert.equal(canStartAudio(missingDevice), false);
  assert.equal(blockedAudioGuidance(missingDevice, async () => undefined)?.titleKey, 'audio_guide_configuration_title');
  snapshot.capabilities!.supported_operations = ['record'];
  snapshot.permissions.microphone = 'denied';
  assert.equal(canStartAudio(audioConversationGate(config, snapshot)), false);
});


test('the gate displays quota before generic configuration guidance and rechecks on retry', () => {
  const config = audioConfigurationDefaults();
  config.recognition.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.providerIssues = { recognition: 'quota_exhausted' };
  snapshot.realtimeReadiness = { supported: true, ready: false, reason: 'Cloud audio quota exhausted' };
  let refreshed = 0;
  for (const mode of ['agent','realtime'] as const) {
    config.conversation.mode = mode;
    const gate = audioConversationGate(config, snapshot);
    assert.equal(canStartAudio(gate), false);
    assert.equal(blockedAudioGuidance(gate, async () => ++refreshed)?.titleKey, 'desktop_flow_cloud_quota_exhausted');
  }
  assert.equal(refreshed, 2);
});

test('runtime failures identify the affected voice operation even after IPC wrapping', () => {
  for (const operation of ['realtime', 'speech', 'recognition'] as const) {
    const guide = audioSetupGuidance('unavailable', "Error invoking remote method 'audio': Error: Cloud audio quota exhausted", operation);
    assert.equal(guide?.quotaOperation, operation);
    if (operation === 'realtime') assert.equal(guide.operationKey, 'audio_realtime_conversation');
    assert.equal(guide?.titleKey, 'desktop_flow_cloud_quota_exhausted');
    assert.equal(audioSetupGuidance('unavailable', 'Cloud audio is rate limited', operation)?.quotaOperation, undefined);
  }
});

test('a speech quota block beats an incomplete input preview, with the affected operation identified', () => {
  const configuration = audioConfigurationDefaults();
  configuration.speech.source = 'provider';
  const snapshot = defaultNativeAudioSnapshot();
  snapshot.providerIssues = { speech: 'quota_exhausted' };
  const gate = audioConversationGate(configuration, snapshot);
  assert.equal(gate.reasonCode, 'quota_exhausted');
  assert.equal(blockedAudioGuidance(gate, async () => {})?.operationKey, 'desktop_voice_cloud_speech');
  assert.notEqual(audioFeatureGate(configuration, snapshot, 'listen').reasonCode, 'quota_exhausted');
});
