// Generated from resources/voice/audio-config-schema.json and audio-config-fixtures.json.
// Do not edit by hand; run node resources/voice/scripts/generate-audio-config.mjs.

export const AUDIO_CONFIGURATION_SCHEMA_VERSION = 4 as const;
export const AUDIO_LANGUAGE_AUTO = "auto" as const;
export const AUDIO_MIN_RATE = 0.5 as const;
export const AUDIO_MAX_RATE = 2.0 as const;
export const AUDIO_DEFAULT_RATE = 1.0 as const;
export const AUDIO_CONFIGURATION_DEFAULTS = {
  "schemaVersion": 4,
  "recognition": {
    "source": "automatic",
    "offlineModelId": null,
    "cloud": {
      "binding": "follow_session",
      "profileId": null,
      "modelId": null
    }
  },
  "speech": {
    "source": "automatic",
    "offlineModelId": null,
    "voice": null,
    "cloud": {
      "binding": "follow_session",
      "profileId": null,
      "modelId": null
    }
  },
  "language": "auto",
  "rate": 1,
  "autoPlayReplies": false,
  "conversation": {
    "mode": "agent",
    "cloud": {
      "binding": "follow_session",
      "profileId": null,
      "modelId": null
    },
    "voice": null,
    "interaction": "turn_based"
  }
} as const;

export type AudioSource = string;
export type AudioProviderKind = 'recognition' | 'speech';
export type AudioReadiness = 'available' | 'permissionRequired' | 'denied' | 'unavailable';
export type AudioRouteStatus = 'ready' | 'permissionRequired' | 'unavailable' | 'invalidRequest';
export type AudioFallbackFailure = 'permission' | 'unavailable' | 'busy' | 'cancelled' | 'timeout' | 'invalidRequest' | 'noSpeech' | 'nativeFailure';

export interface AudioVoiceSelection {
  source: AudioSource;
  id: string;
  modelId?: string | null;
  profileId?: string;
}

export interface AudioCloudBinding {
  workspaceId?: string;
  binding: 'follow_session' | 'explicit_profile' | string;
  profileId: string | null;
  modelId: string | null;
}

export interface AudioConversationPreference {
  mode: 'agent' | 'realtime' | string;
  interaction: 'turn_based' | 'interruptible' | string;
  cloud: AudioCloudBinding;
  voice: AudioVoiceSelection | null;
}

export interface AudioProviderContext { profileId: string; providerId?: string }
export interface AudioProviderCapability {
  profileId: string;
  providerId: string;
  kind: AudioProviderKind;
  supported: boolean;
  readiness: 'ready' | 'configurationRequired' | 'unreachable' | 'unsupported';
  defaultModelId: string | null;
  modelIds: readonly (string | null)[];
}

export interface AudioRecognitionPreference {
  source: AudioSource;
  offlineModelId: string | null;
  cloud: AudioCloudBinding;
}

export interface AudioSpeechPreference extends AudioRecognitionPreference {
  voice: AudioVoiceSelection | null;
}

export interface AudioConfigurationV4 {
  schemaVersion: typeof AUDIO_CONFIGURATION_SCHEMA_VERSION;
  recognition: AudioRecognitionPreference;
  speech: AudioSpeechPreference;
  conversation: AudioConversationPreference;
  language: string;
  rate: number;
  autoPlayReplies: boolean;
}

export interface AudioOfflineModelAvailability {
  id: string;
  kind: AudioProviderKind;
  languages: readonly string[];
  installed: boolean;
  voiceIds?: readonly string[];
}

export interface AudioRouteRequest {
  kind: AudioProviderKind;
  preference: AudioRecognitionPreference | AudioSpeechPreference;
  /** Must be resolved from the config/device locale when the operation begins. */
  language: string;
  sessionContext?: AudioProviderContext;
  providerCapabilities?: readonly AudioProviderCapability[];
  systemStatus: AudioReadiness;
  /** Keep this in shared model catalog order for deterministic automatic selection. */
  offlineModels: readonly AudioOfflineModelAvailability[];
  systemVoiceIds?: readonly string[];
  /** An explicit per-operation selection overrides a stored voice, including null. */
  voiceOverride?: AudioVoiceSelection | null;
}

export interface AudioRouteResolution {
  requested: { source: string; offlineModelId: string | null; voice: AudioVoiceSelection | null };
  effective: { source: 'system' | 'offline' | 'provider'; profileId?: string; providerId?: string; modelId: string | null; voiceId: string | null } | null;
  status: AudioRouteStatus;
  reason: string;
  fallbackReason: string | null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizeSource(value: unknown, fallback = 'automatic'): string {
  const source = typeof value === 'string' ? value.trim() : '';
  return source || fallback;
}

function normalizeModelId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeLanguage(value: unknown): string {
  const language = typeof value === 'string' ? value.trim() : '';
  return !language || language.toLowerCase() === AUDIO_LANGUAGE_AUTO ? AUDIO_LANGUAGE_AUTO : language;
}

function normalizeRate(value: unknown): number {
  const rate = typeof value === 'number' && Number.isFinite(value) ? value : AUDIO_DEFAULT_RATE;
  return Math.min(AUDIO_MAX_RATE, Math.max(AUDIO_MIN_RATE, rate));
}

function normalizeVoice(value: unknown): AudioVoiceSelection | null {
  if (value === null || value === undefined) return null;
  const raw = asObject(value);
  const source = normalizeSource(raw.source, '');
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!source || !id) return null;
  if (source === 'provider') return { source, id, ...(normalizeModelId(raw.profileId) ? { profileId: raw.profileId as string } : {}), ...(normalizeModelId(raw.modelId) ? { modelId: raw.modelId as string } : {}) };
  if (source === 'offline') {
    const modelId = normalizeModelId(raw.modelId);
    return modelId ? { source, modelId, id } : { source, id };
  }
  return { source, id };
}

export function normalizeCloudBinding(value: unknown): AudioCloudBinding {
  const raw = asObject(value);
  return { ...(normalizeModelId(raw.workspaceId) ? { workspaceId: String(raw.workspaceId) } : {}), binding: typeof raw.binding === 'string' ? raw.binding : 'follow_session', profileId: normalizeModelId(raw.profileId), modelId: normalizeModelId(raw.modelId) };
}

function normalizePreference(value: unknown, kind: AudioProviderKind): AudioRecognitionPreference | AudioSpeechPreference {
  const raw = asObject(value);
  const preference: AudioRecognitionPreference | AudioSpeechPreference = {
    source: normalizeSource(raw.source),
    offlineModelId: normalizeModelId(raw.offlineModelId),
    cloud: normalizeCloudBinding(raw.cloud),
    ...(kind === 'speech' ? { voice: normalizeVoice(raw.voice) } : {}),
  } as AudioRecognitionPreference | AudioSpeechPreference;
  return preference;
}

export function audioConfigurationDefaults(): AudioConfigurationV4 {
  return JSON.parse(JSON.stringify(AUDIO_CONFIGURATION_DEFAULTS)) as AudioConfigurationV4;
}

export function normalizeAudioConfiguration(value: unknown): AudioConfigurationV4 {
  const raw = asObject(value);
  if (raw.schemaVersion !== AUDIO_CONFIGURATION_SCHEMA_VERSION) return audioConfigurationDefaults();
  const recognition = normalizePreference(raw.recognition, 'recognition') as AudioRecognitionPreference;
  const speech = normalizePreference(raw.speech, 'speech') as AudioSpeechPreference;
  return {
    schemaVersion: AUDIO_CONFIGURATION_SCHEMA_VERSION,
    recognition,
    speech,
    conversation: { interaction: typeof asObject(raw.conversation).interaction === 'string' ? asObject(raw.conversation).interaction as string : 'turn_based', mode: typeof asObject(raw.conversation).mode === 'string' ? asObject(raw.conversation).mode as string : 'agent', cloud: normalizeCloudBinding(asObject(raw.conversation).cloud), voice: normalizeVoice(asObject(raw.conversation).voice) },
    language: normalizeLanguage(raw.language),
    rate: normalizeRate(raw.rate),
    autoPlayReplies: raw.autoPlayReplies === true,
  };
}

export function resolveAudioLanguage(configured: unknown, deviceLocale: unknown): string {
  const language = normalizeLanguage(configured);
  if (language !== AUDIO_LANGUAGE_AUTO) return language;
  return typeof deviceLocale === 'string' && deviceLocale.trim() ? deviceLocale.trim() : 'en-US';
}

function matchesLanguage(languages: readonly string[], requested: string): boolean {
  const language = requested.toLowerCase();
  return languages.some((supported) => {
    const candidate = supported.toLowerCase();
    return language === candidate || language.startsWith(`${candidate}-`);
  });
}

function routeResult(
  requested: AudioRouteResolution['requested'],
  effective: AudioRouteResolution['effective'],
  status: AudioRouteStatus,
  reason: string,
  fallbackReason: string | null = null,
): AudioRouteResolution {
  return { requested, effective, status, reason, fallbackReason };
}

function unavailable(requested: AudioRouteResolution['requested'], reason: string, status: AudioRouteStatus = 'unavailable', fallbackReason: string | null = null): AudioRouteResolution {
  return routeResult(requested, null, status, reason, fallbackReason);
}

function resolveSystem(
  requested: AudioRouteResolution['requested'],
  request: AudioRouteRequest,
  voice: AudioVoiceSelection | null,
): AudioRouteResolution {
  const state = request.systemStatus;
  if (state === 'available' || state === 'permissionRequired') {
    const voiceId = voice?.id && voice.id !== 'default' ? voice.id : null;
    if (voiceId && request.systemVoiceIds && !request.systemVoiceIds.includes(voiceId)) {
      return unavailable(requested, 'systemVoiceUnknown');
    }
    return routeResult(requested, { source: 'system', modelId: null, voiceId }, state === 'available' ? 'ready' : 'permissionRequired', state === 'available' ? 'ready' : 'systemPermissionRequired');
  }
  return unavailable(requested, state === 'denied' ? 'systemDenied' : 'systemUnavailable');
}

function resolveOffline(
  requested: AudioRouteResolution['requested'],
  request: AudioRouteRequest,
  modelId: string | null,
  voice: AudioVoiceSelection | null,
): AudioRouteResolution {
  const models = request.offlineModels;
  let model: AudioOfflineModelAvailability | undefined;
  if (modelId !== null) {
    model = models.find((entry) => entry.id === modelId);
    if (!model) return unavailable(requested, 'offlineModelUnknown');
    if (model.kind !== request.kind) return unavailable(requested, 'offlineModelKindMismatch');
    if (!matchesLanguage(model.languages, request.language)) return unavailable(requested, 'offlineModelUnsupportedLanguage');
    if (!model.installed) return unavailable(requested, 'offlineModelNotInstalled');
  } else {
    const compatible = models.filter((entry) => entry.kind === request.kind && matchesLanguage(entry.languages, request.language));
    model = compatible.find((entry) => entry.installed);
    if (!model) return unavailable(requested, compatible.length ? 'offlineModelNotInstalled' : 'noCompatibleOfflineModel');
  }
  if (voice?.source === 'offline') {
    if (voice.modelId !== model.id) return unavailable(requested, 'offlineModelConflict', 'invalidRequest');
    if (model.voiceIds && !model.voiceIds.includes(voice.id)) return unavailable(requested, 'offlineVoiceUnknown');
  }
  return routeResult(requested, { source: 'offline', modelId: model.id, voiceId: voice?.source === 'offline' ? voice.id : null }, 'ready', 'ready');
}

export function resolveAudioRoute(request: AudioRouteRequest): AudioRouteResolution {
  const preference = request.preference;
  const source = normalizeSource(preference.source);
  const offlineModelId = normalizeModelId(preference.offlineModelId);
  const storedVoice = 'voice' in preference ? preference.voice : null;
  const voice = request.voiceOverride !== undefined ? request.voiceOverride : storedVoice;
  const requested = { source, offlineModelId, voice: voice ?? null };
  if (!request.language || normalizeLanguage(request.language) === AUDIO_LANGUAGE_AUTO) return unavailable(requested, 'languageUnresolved', 'invalidRequest');
  if (source === 'provider') return resolveProviderAudioRoute(request, requested, voice ?? null);
  if (source !== 'automatic' && source !== 'system' && source !== 'offline') return unavailable(requested, 'unsupportedSource');
  if (voice && voice.source !== 'system' && voice.source !== 'offline') return unavailable(requested, 'unsupportedVoiceSource', 'invalidRequest');
  if (voice && source !== 'automatic' && voice.source !== source) return unavailable(requested, 'voiceSourceMismatch', 'invalidRequest');
  if (voice?.source === 'offline' && offlineModelId && offlineModelId !== voice.modelId) return unavailable(requested, 'offlineModelConflict', 'invalidRequest');
  if (source === 'system' || (source === 'automatic' && voice?.source === 'system')) {
    return resolveSystem(requested, request, voice?.source === 'system' ? voice : null);
  }
  if (source === 'offline' || (source === 'automatic' && voice?.source === 'offline')) {
    return resolveOffline(requested, request, voice?.source === 'offline' ? voice.modelId ?? null : offlineModelId, voice);
  }
  const provider = resolveProviderAudioRoute(request, requested, null);
  if (provider.status === 'ready') return provider;
  const system = resolveSystem(requested, request, null);
  if (system.status === 'ready' || system.status === 'permissionRequired') return system;
  const offline = resolveOffline(requested, request, offlineModelId, null);
  return { ...offline, fallbackReason: system.reason };
}

export function isAudioFallbackAllowed(failure: AudioFallbackFailure | string, operationStarted: boolean): boolean {
  return !operationStarted && (failure === 'permission' || failure === 'unavailable');
}

function resolveProviderAudioRoute(request: AudioRouteRequest, requested: AudioRouteResolution['requested'], voice: AudioVoiceSelection | null): AudioRouteResolution {
  // A previous manual selection can remain saved while the source is automatic.
  const cloud = normalizeCloudBinding(requested.source === 'automatic' ? undefined : request.preference.cloud);
  if (cloud.binding !== 'follow_session' && cloud.binding !== 'explicit_profile') return unavailable(requested, 'providerBindingInvalid', 'invalidRequest');
  const profileId = cloud.binding === 'follow_session' ? request.sessionContext?.profileId : cloud.profileId;
  if (!profileId) return unavailable(requested, cloud.binding === 'follow_session' ? 'sessionProfileRequired' : 'providerProfileRequired');
  const capability = request.providerCapabilities?.find((entry) => entry.profileId === profileId && entry.kind === request.kind);
  if (!capability || !capability.supported) return unavailable(requested, 'providerOperationUnsupported');
  if (capability.readiness !== 'ready') return unavailable(requested, capability.readiness === 'unreachable' ? 'providerUnreachable' : 'providerConfigurationRequired');
  const modelId = cloud.modelId ?? capability.defaultModelId;
  if (!capability.modelIds.includes(modelId)) return unavailable(requested, 'providerModelUnsupported');
  if (voice && (voice.source !== 'provider' || voice.profileId !== profileId || (voice.modelId ?? null) !== modelId)) return unavailable(requested, 'providerVoiceScopeMismatch', 'invalidRequest');
  return routeResult(requested, { source: 'provider', profileId, providerId: capability.providerId, modelId, voiceId: voice?.id ?? null }, 'ready', 'ready');
}
