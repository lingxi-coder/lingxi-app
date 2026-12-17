import { resolveAudioLanguage, resolveAudioRoute, type AudioConfigurationV4, type AudioProviderKind, type AudioReadiness } from './generatedAudioConfiguration.js';
import type { NativeAudioSnapshot } from './nativeAudio.js';
import { offlineVoiceModels } from './voiceModelCatalog.js';

function systemReadiness(snapshot: NativeAudioSnapshot, kind: AudioProviderKind): AudioReadiness {
  if (kind === 'speech') return snapshot.voices.some(voice => voice.source === 'system') ? 'available' : 'unavailable';
  switch (snapshot.permissions.speech) {
    case 'authorized': return snapshot.recognizerAvailable ? 'available' : 'unavailable';
    case 'not_determined': return 'permissionRequired';
    case 'denied':
    case 'restricted': return 'denied';
    default: return 'unavailable';
  }
}

/** Use the same local fallback decision before and after a system authorization prompt. */
export function resolveNativeAudioRoute(
  configuration: AudioConfigurationV4,
  snapshot: NativeAudioSnapshot,
  kind: AudioProviderKind,
  language = resolveAudioLanguage(configuration.language, snapshot.localeTag),
) {
  return resolveAudioRoute({
    kind, preference: configuration[kind], language,
    systemStatus: systemReadiness(snapshot, kind),
    offlineModels: offlineVoiceModels.map((entry) => ({
      id: entry.id,
      kind: entry.kind === 'stt' ? 'recognition' : 'speech',
      languages: entry.languages,
      installed: snapshot.models.some((model) => model.modelId === entry.id && model.state.type === 'ready'),
    })),
    sessionContext: snapshot.sessionContext, providerCapabilities: snapshot.providerCapabilities,
  });
}
