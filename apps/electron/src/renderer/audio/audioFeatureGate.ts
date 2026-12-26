import { realtimeFailureDetail } from '../../shared/realtimeAudio.js';
import type { AudioOperationKindDto } from '@lingxi/bridge-client';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration.js';
import { resolveNativeAudioRoute } from '../../shared/nativeAudioRoute.js';
import type { NativeAudioSnapshot } from '../../shared/nativeAudio.js';
import { tr } from '../i18n/locale';

export interface AudioFeatureGate {
  visible: boolean;
  ready: boolean;
  canRequestPermission?: boolean;
  reason?: string;
  reasonCode?: string;
}

/** Start the native operation on a user gesture so its permission wait shares cancellation and ownership. */
export function canStartAudio(gate: AudioFeatureGate): boolean {
  return gate.ready || gate.canRequestPermission === true;
}

/** Settings remain reachable even when a usage operation is unsupported. */
export function audioFeatureGate(configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot, operation: AudioOperationKindDto): AudioFeatureGate {
  const kind = operation === 'listen' ? 'recognition' : 'speech';
  const preference = kind === 'recognition' ? configuration.recognition : configuration.speech;
  const route = resolveNativeAudioRoute(configuration, snapshot, kind);
  const provider = preference.source === 'provider' || route.effective?.source === 'provider';
  if (route.reason === 'providerOperationUnsupported') return { visible: true, ready: false, reason: tr('audio_operation_unsupported'), reasonCode: route.reason };
  const deviceOperation = provider ? (operation === 'listen' ? 'record' : undefined) : operation;
  if (deviceOperation && !snapshot.capabilities?.supported_operations.includes(deviceOperation)) {
    return { visible: true, ready: false, reason: tr('audio_operation_unsupported'), reasonCode: 'unsupported' };
  }
  // Provider transcription uses native capture; provider speech uses native playback.
  // Their model readiness comes from the hosted route, not the helper's recognizer.
  const operationReadiness = provider
    ? operation === 'listen'
      ? snapshot.capabilities?.readiness.find((entry) => entry.operation === 'record')?.state
      : snapshot.activeRecordingCount > 0 || snapshot.activePlaybackCount > 0 ? 'busy' : 'ready'
    : snapshot.capabilities?.readiness.find((entry) => entry.operation === operation)?.state;
  if (operationReadiness === 'busy') return { visible: true, ready: false, reasonCode: 'busy', reason: tr('desktop_audio_gate_busy') };
  if (operation === 'listen') {
    const microphone = snapshot.permissions.microphone;
    const speechBlocked = route.reason === 'systemDenied' || (route.fallbackReason === 'systemDenied' && !route.effective);
    if (speechBlocked || (route.effective && (microphone === 'denied' || microphone === 'unavailable'))) {
      return { visible: true, ready: false, reasonCode: 'permission_denied',
        reason: microphone === 'granted' ? tr('voice_needs_permission_setup') : tr('desktop_audio_gate_microphone') };
    }
    const needsPrompt = microphone === 'prompt' || route.status === 'permissionRequired';
    if (needsPrompt && (route.status === 'ready' || route.status === 'permissionRequired')
      && (!operationReadiness || operationReadiness === 'ready' || operationReadiness === 'needs_permission')) {
      return { visible: true, ready: false, canRequestPermission: true, reasonCode: 'permission_required',
        reason: microphone === 'prompt' ? tr('desktop_audio_gate_microphone') : tr('voice_needs_permission_setup') };
    }
  }
  const ready = route.status === 'ready' && (!operationReadiness || operationReadiness === 'ready');
  const deviceReason = operationReadiness === 'missing_model' ? tr('desktop_audio_gate_missing_model')
    : operationReadiness === 'needs_permission' ? tr('voice_needs_permission_setup')
      : tr('desktop_audio_gate_unavailable');
  const reasonCode = route.reason === 'ready'
    ? operationReadiness === 'needs_permission' ? 'permission_denied' : 'systemUnavailable'
    : /offline|language|CompatibleOfflineModel/i.test(route.reason) ? 'missing_model' : route.reason;
  return { visible: true, ready, ...(ready ? {} : {
    reason: route.reason === 'ready' ? deviceReason : tr('desktop_audio_gate_unavailable'),
    reasonCode,
  }) };
}

export function audioConversationGate(configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot): AudioFeatureGate {
  if (configuration.conversation.mode === 'realtime') {
    const live = snapshot.realtimeReadiness;
    const ready = live?.supported === true && live.ready;
    return { visible: true, ready, ...(!ready ? { reason: tr('audio_realtime_unavailable'), reasonCode: 'realtimeUnavailable' } : {}) };
  }
  const input = audioFeatureGate(configuration, snapshot, 'listen');
  const output = audioFeatureGate(configuration, snapshot, 'speak');
  const gate = canStartAudio(input) && !output.ready ? output : input;
  return { ...gate, visible: input.visible && output.visible };
}

/** A temporary failed attempt does not change the device's declared support. */
export function voiceStateAfterAudioFailure(kind: string): 'idle' | 'denied' | 'unsupported' {
  if (kind === 'permission_denied') return 'denied';
  if (kind === 'unsupported') return 'unsupported';
  return 'idle';
}

export interface AudioSetupGuidance { title: string; description: string; titleKey: string; descriptionKey: string }

function guidance(titleKey: string, descriptionKey: string): AudioSetupGuidance {
  return { title: tr(titleKey), description: tr(descriptionKey), titleKey, descriptionKey };
}

/** A blocked tap can refresh configuration, but must never queue a delayed microphone start. */
export function blockedAudioGuidance(gate: AudioFeatureGate, refresh: () => Promise<unknown>): AudioSetupGuidance | null {
  if (canStartAudio(gate)) return null;
  if (gate.reasonCode === 'busy' || gate.reasonCode === 'permission_denied') return audioSetupGuidance('unavailable', gate.reasonCode);
  void refresh().catch(() => undefined);
  return guidance('audio_guide_configuration_title', gate.reasonCode === 'realtimeUnavailable' ? 'audio_realtime_unavailable' : 'audio_guide_configuration_detail');
}

/** The same fixed categories arrive in native states and Electron's wrapped IPC errors. */
export function realtimeAudioGuidance(detail: string): AudioSetupGuidance {
  const code = detail.split(': ').pop();
  switch (code) {
    case realtimeFailureDetail('account'): return guidance('audio_guide_configuration_title', 'desktop_voice_realtime_account_hint');
    case realtimeFailureDetail('configuration'): return guidance('audio_guide_configuration_title', 'desktop_voice_realtime_configuration_hint');
    case realtimeFailureDetail('session'): return guidance('audio_guide_configuration_title', 'desktop_voice_realtime_session_hint');
    case realtimeFailureDetail('timeout'): return guidance('desktop_voice_realtime_timeout', 'desktop_voice_realtime_retry_hint');
    case realtimeFailureDetail('connection'): return guidance('desktop_voice_realtime_connection', 'desktop_voice_realtime_retry_hint');
    case realtimeFailureDetail('provider'): return guidance('desktop_voice_realtime_provider', 'desktop_voice_realtime_retry_hint');
    case realtimeFailureDetail('busy'): return guidance('desktop_audio_gate_busy', 'desktop_audio_guide_busy_detail');
    case realtimeFailureDetail('permission_denied'): return guidance('audio_guide_permission_title', 'desktop_audio_guide_permission_detail');
    default: return audioSetupGuidance('unavailable', detail) ?? guidance('audio_guide_retry_title', 'audio_guide_retry_detail');
  }
}

/** Offer an actionable setting, without exposing transport or route internals. */
export function audioSetupGuidance(kind: string, message = ''): AudioSetupGuidance | null {
  if (kind === 'cancelled') return null;
  if (kind === 'permission_denied' || /授权|permission|denied/i.test(message)) return guidance('audio_guide_permission_title', 'desktop_audio_guide_permission_detail');
  if (/foreground/i.test(message)) return guidance('desktop_audio_guide_foreground_title', 'desktop_audio_guide_foreground_detail');
  if (/\b429\b/.test(message)) return guidance('audio_guide_quota_title', 'desktop_audio_guide_quota_detail');
  if (kind === 'no_speech' || /no speech|no-speech/i.test(message)) return guidance('voice_no_speech_recognized', 'desktop_audio_guide_no_speech_detail');
  if (kind === 'unsupported' || message === 'unsupported' || /providerOperationUnsupported|不支持/i.test(message)) return guidance('audio_operation_unsupported', 'desktop_audio_guide_unsupported_detail');
  if (/systemUnavailable|noAvailableSource|missing_model|missingModel|语言|模型/i.test(message)) return guidance('audio_guide_configuration_title', 'desktop_audio_guide_model_detail');
  if (kind === 'busy' || message === 'busy') return guidance('desktop_audio_gate_busy', 'desktop_audio_guide_busy_detail');
  return guidance('audio_guide_retry_title', 'audio_guide_retry_detail');
}
