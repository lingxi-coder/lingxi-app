import type { AudioConfigurationV4 } from './generatedAudioConfiguration.js';
import type { NativeAudioSnapshot } from './nativeAudio.js';

export const CH_REALTIME_AUDIO_COMMAND = 'lingxi:audio:realtime-command';
export const CH_REALTIME_AUDIO_STATE = 'lingxi:audio:realtime-state';
// Correlation only. The main process independently verifies the runtime and
// account. The private provider operation ID never crosses this boundary.
export type NativeRealtimeAudioRequest = { sessionId: string; requestId: string };
export interface NativeRealtimeAudioState {
  requestId?: string;
  phase: 'checking' | 'requestingPermission' | 'configurationRequired' | 'listening' | 'recognizing' | 'thinking' | 'speaking' | 'interrupting' | 'paused' | 'failed';
  detail: string;
  generation: number;
  sessionId?: string;
  /** Echoed only when admission failed before a single byte was sent. */
  rejectedReviewId?: string;
}
export type NativeRealtimeAudioCommand = 'start' | 'commit' | 'stop' | RecordedTurn;

// Electron serializes invoke errors as strings. Only send a fixed category to
// the renderer, regardless of whether the failure was preflight or a wire event.
export type RealtimeFailure = 'account' | 'configuration' | 'connection' | 'session' | 'timeout'
  | 'provider' | 'busy' | 'permission_denied' | 'device';
export const realtimeFailureDetail = (reason: RealtimeFailure) => `realtime_audio/${reason}`;

// A one-shot turn is only allowed on the current account's existing Agent connection.
export interface RecordedTurn {
  reviewId?: string;
  chatVoice?: boolean;
  question?: string;
  type: 'recorded_turn';
  sessionId: string;
  profileId: string;
  accountScope: string;
  model: string;
  revision: number;
  wav: Uint8Array;
  isolated?: boolean;
}

export const clipSeconds = 20;
export const maxClipBytes = 44 + clipSeconds * 24_000 * 2;

// Accept canonical PCM16 only. Reject inconsistent lengths instead of trimming recordings.
export function checkedClip(wav: Uint8Array) {
  if (!(wav instanceof Uint8Array) || wav.length < 46 || wav.length > maxClipBytes || wav.length % 2) {
    throw new Error('invalid recording size');
  }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const rate = view.getUint32(24, true);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(4, true) !== wav.length - 8 ||
      view.getUint32(8) !== 0x57415645 || view.getUint32(12) !== 0x666d7420 ||
      view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 ||
      ![16_000, 24_000].includes(rate) || view.getUint32(28, true) !== 2 * rate ||
      view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16 ||
      view.getUint32(36) !== 0x64617461 || view.getUint32(40, true) !== wav.length - 44 ||
      wav.length - 44 > rate * 2 * clipSeconds) throw new Error('invalid recording format');
  return { rate, frames: (wav.length - 44) / 2 };
}

export function isRecordedTurn(value: unknown): value is RecordedTurn {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<RecordedTurn>;
  if (v.reviewId !== undefined && (typeof v.reviewId !== 'string' || !/^[a-f0-9-]{36}$/i.test(v.reviewId))) return false;
  if (v.chatVoice !== undefined && (v.chatVoice !== true || !v.isolated || typeof v.question !== 'string' || v.question.length > 4096 || !supportsChatVoice(v.model))) return false;
  if (v.type !== 'recorded_turn' || !Number.isSafeInteger(v.revision) ||
    (v.isolated !== undefined && typeof v.isolated !== 'boolean') ||
    ![v.sessionId, v.profileId, v.accountScope, v.model].every(id => typeof id === 'string' && id.length > 0 && id.length <= 512) ||
    !(v.wav instanceof Uint8Array)) return false;
  try { checkedClip(v.wav); return true; } catch { return false; }
}

export function realtimeDestination(
  snapshot: Pick<NativeAudioSnapshot, 'sessionContext' | 'realtimeReadiness'> | undefined,
  configuration: AudioConfigurationV4,
  sessionId: string | null | undefined,
  revision: number,
) {
  const context = snapshot?.sessionContext;
  const route = snapshot?.realtimeReadiness;
  const { mode, interaction, cloud } = configuration.conversation;
  const model = cloud.modelId ?? route?.defaultModelId;
  const explicit = cloud.binding === 'explicit_profile';
  const profileId = explicit ? cloud.profileId : context?.profileId;
  if (!sessionId || context?.sessionId !== sessionId || !context.accountScope || !profileId ||
      !route?.supported || !route.ready || profileId !== route.profileId || !model ||
      mode !== 'realtime' || !['turn_based', 'interruptible'].includes(interaction)) return;
  if (cloud.binding !== 'follow_session' && !explicit) return;
  // A profile name may survive credential replacement. Bind the selected audio account.
  const accountScope = explicit || context.accountScope === 'unbound' ? route.accountScope : context.accountScope;
  if (!accountScope || accountScope === 'unbound') return;
  return { sessionId, profileId, accountScope, model, revision };
}

export function recordingDestination(
  snapshot: Pick<NativeAudioSnapshot, 'sessionContext' | 'realtimeReadiness'> | undefined,
  configuration: AudioConfigurationV4,
  sessionId: string | null | undefined,
  revision: number,
): Omit<RecordedTurn, 'type' | 'wav'> | undefined {
  const destination = realtimeDestination(snapshot, configuration, sessionId, revision);
  const route = snapshot?.realtimeReadiness;
  if (!destination || !route) return;
  const { model } = destination;
  const explicit = configuration.conversation.cloud.binding === 'explicit_profile';
  const standalone = (route.providerId === 'zhipu' && model === 'glm-realtime') ||
    (route.providerId === 'qwen' && ['qwen3.8-omni-flash-realtime', 'qwen3.5-omni-plus-realtime', 'qwen3.5-omni-flash-realtime'].includes(model));
  if (!standalone && !(route.providerId === 'google' && model === 'gemini-3.8-live') &&
      !(route.providerId === 'openai' && model === 'gpt-realtime-2.1')) return;
  return { ...destination, ...(standalone || explicit ? { isolated: true } : {}) };
}

/** A regular Chat turn does not inherit a realtime service or its voice. */
export type ChatRecording = RecordedTurn & { question: string };
export function supportsChatVoice(model?: string) {
  return !!model && ['gpt-audio-1.5','gpt-audio','glm-4-voice','qwen3.5-omni-plus','qwen3.5-omni-flash'].includes(model);
}
export function chatAudioModel(reference?: string | null) {
  const model = reference?.split('/').at(-1);
  if (!model) return;
  if (['gpt-audio-1.5','gpt-audio','glm-4-voice','qwen3.5-omni-plus','qwen3.5-omni-flash'].includes(model)
    || /^gemini-(?:2[.]5-(?:flash(?:-lite)?|pro)|3-flash-preview|3[.]1-(?:flash-lite|pro-preview)|3[.][5-8]-flash(?:-lite)?|4-(?:argon|carbon|hydrogen)|flash(?:-lite)?-latest)$/.test(model)) return model;
}

export function chatRecordingDestination(
  snapshot: Pick<NativeAudioSnapshot, 'sessionContext'> | undefined,
  reference: string | null | undefined, sessionId: string | null | undefined,
): Omit<RecordedTurn,'type'|'wav'> | undefined {
  const context = snapshot?.sessionContext;
  const model = chatAudioModel(reference);
  if (!context?.profileId || !context.accountScope || !sessionId || context.sessionId !== sessionId || !model) return;
  return { sessionId, profileId: context.profileId, accountScope: context.accountScope, model, revision: 0 };
}

/** Prepare a reviewed clip for a different native input rate without mutating the draft. */
export function voiceReplyWave(wav: Uint8Array<ArrayBuffer>, model: string): Uint8Array<ArrayBuffer> {
  const { rate, frames } = checkedClip(wav);
  const desired = model === 'gpt-realtime-2.1' ? 24_000 : 16_000;
  if (rate === desired) return wav;
  const samples = Math.max(1, Math.floor(frames * desired / rate));
  const input = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const result = new Uint8Array(44 + samples * 2);
  result.set(wav.subarray(0, 44));
  const output = new DataView(result.buffer);
  output.setUint32(4, result.length - 8, true);
  output.setUint32(24, desired, true);
  output.setUint32(28, desired * 2, true);
  output.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const position = i * rate / desired;
    const left = Math.floor(position);
    const a = input.getInt16(44 + left * 2, true);
    const b = input.getInt16(44 + Math.min(frames - 1, left + 1) * 2, true);
    output.setInt16(44 + i * 2, a + (b - a) * (position - left), true);
  }
  return result;
}
