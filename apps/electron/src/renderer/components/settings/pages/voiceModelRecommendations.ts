import type { AudioConfigurationV4, AudioProviderKind } from '../../../../shared/generatedAudioConfiguration';
import type { NativeAudioSnapshot } from '../../../../shared/nativeAudio';

type Kind = AudioProviderKind | 'conversation';
type ModelId = string | null;
type Recommendations = Partial<Record<Kind, readonly ModelId[]>>;
const geminiSpeech = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];

// Desktop menu order only. Keep these IDs in sync with llm-client's audio/catalog.rs.
// A model still has to be advertised for the exact account, operation and region.
const recommended = new Map<string, Recommendations>([
  ['openai', {
    recognition: ['gpt-transcribe'],
    // Compatibility with the existing /audio/speech endpoint until its retirement.
    speech: ['gpt-4o-mini-tts'],
    conversation: ['gpt-realtime-2.1', 'gpt-live-1.2'],
  }],
  ['openai-chatgpt', { conversation: ['gpt-live-1.1-codex'] }],
  ['xai', {
    recognition: ['grok-voice-transcribe-2.0'],
    speech: [null], // Native REST service without a model selector.
    conversation: ['grok-voice-latest', 'grok-voice-3.0'],
  }],
  ['google', {
    speech: geminiSpeech,
    conversation: ['gemini-3.8-live', 'gemini-live-duplex-1'],
  }],
  ['vertex', {
    speech: ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-tts', 'gemini-2.5-pro-tts'],
  }],
  ['minimax', {
    recognition: ['asr-1.0'],
    speech: ['speech-2.8-hd', 'speech-2.8-turbo'],
  }],
  ['qwen', {
    speech: ['qwen3-tts-flash'],
    conversation: ['qwen3.8-omni-flash-realtime'],
  }],
  ['zhipu', { recognition: ['glm-asr-2512'], conversation: ['glm-realtime'] }],
]);

export function recommendedVoiceModels({
  kind, providerId, bindingId, modelIds, supported,
}: {
  kind: Kind;
  providerId?: string;
  bindingId?: string;
  modelIds?: readonly ModelId[];
  supported?: boolean;
}): ModelId[] {
  if (supported === false || !modelIds?.length) return [];
  const available = new Set(modelIds);
  let provider = providerId ?? bindingId;
  if (bindingId === 'openai-chatgpt') provider = bindingId;
  // Vertex and Gemini API share the provider ID but advertise distinct TTS catalogs.
  if (provider === 'google' && kind === 'speech' && !geminiSpeech.some(id => available.has(id))) provider = 'vertex';
  const catalog = provider && recommended.get(provider);
  if (catalog) {
    const choices = (catalog[kind] ?? []).filter(id => available.has(id));
    return choices.slice(0, provider === 'xai' && kind === 'conversation' ? 1 : 3);
  }

  // OpenRouter and custom catalogs have no release timestamps. Preserve host
  // order, skip dated snapshots and avoid offering retired upstream models.
  return [...available].filter(id => {
    if (id === null) return true;
    if (!id.trim() || /[-_]20\d{2}-?\d{2}-?\d{2}$/.test(id)) return false;
    const [upstream, model] = id.split('/');
    const known = recommended.get(upstream);
    return !model || !known || known[kind]?.includes(model);
  }).slice(0, 3);
}

function usesCloud(part: AudioConfigurationV4[Kind]) {
  return 'mode' in part ? part.mode === 'realtime' : part.source === 'provider';
}

/** Compare the chosen route only. A new voice, rate or unrelated setting must
 * not force migration of an existing model, including the provider default. */
export function voiceModelMenu(
  kind: Kind, draft: AudioConfigurationV4, saved: AudioConfigurationV4, snapshot: NativeAudioSnapshot,
  bindingFor: (id: string) => string | undefined, probedDraft: boolean,
) {
  const cloud = draft[kind].cloud;
  const previous = saved[kind].cloud;
  const resolvedProfile = cloud.binding === 'follow_session' ? snapshot.sessionContext?.profileId
    : cloud.binding === 'explicit_profile' ? cloud.profileId : undefined;
  const audioCapability = kind === 'conversation' ? undefined
    : snapshot.providerCapabilities?.find(entry => entry.kind === kind && entry.profileId === resolvedProfile);
  const realtime = snapshot.realtimeReadiness;
  const capability = kind !== 'conversation' ? audioCapability
    : realtime?.profileId && realtime.profileId !== resolvedProfile ? undefined : realtime;
  const selectableModels = recommendedVoiceModels({
    kind, providerId: capability?.providerId, supported: capability?.supported, modelIds: capability?.modelIds,
    bindingId: resolvedProfile ? bindingFor(resolvedProfile) : undefined,
  });
  // The host echoes an explicit model in defaultModelId. After a route change,
  // wait for the actual draft probe before accepting an implicit default.
  const newRoute = usesCloud(draft[kind]) && (!usesCloud(saved[kind])
    || cloud.binding !== previous.binding || cloud.modelId !== previous.modelId
    || (cloud.binding === 'explicit_profile' && cloud.profileId !== previous.profileId));
  const pendingDefault = newRoute && !cloud.modelId && !probedDraft;
  const effectiveModel = cloud.modelId ?? (pendingDefault ? null : capability?.defaultModelId ?? null);
  const selected = !pendingDefault && selectableModels.includes(effectiveModel);
  return {
    resolvedProfile, audioCapability, capability, selectableModels, effectiveModel, selected,
    needsSelection: newRoute && !selected,
    retained: !newRoute && !selected && effectiveModel !== null && capability?.supported === true,
  };
}
