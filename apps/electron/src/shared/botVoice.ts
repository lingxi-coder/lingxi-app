import { botVoiceDelivery, type BotInputKind, type BotReplyPreference } from '../../../../packages/teams/bot-voice.js';
import type { AudioConfigurationV4, AudioVoiceSelection } from './generatedAudioConfiguration.js';
export type { BotInputKind } from '../../../../packages/teams/bot-voice.js';

/** Exposed as one capability on hosts with the native audio service. */
export interface DesktopBotAudio {
  speech: import('../../../../packages/teams/voice-input.js').SpeechInputApi;
  request(session: string, command: Record<string, unknown>): Promise<unknown>;
  listen(listener: (packet: unknown) => void): () => void;
}

/** Local, maintainer-only preferences. Never publish provider references as Bot metadata. */
export interface BotVoice {
  version: 1;
  reply: BotReplyPreference;
  service?: { source: 'system' | 'offline' } | { source: 'provider'; profileId: string; accountScope: string };
  /** Missing means inherit, null explicitly selects the service default. */
  modelId?: string | null;
  voice?: AudioVoiceSelection | null;
  rate?: number;
}

export const defaultBotVoice: BotVoice = { version: 1, reply: 'follow' };

export function botReplyFormat(input: BotInputKind, settings = defaultBotVoice) {
  return botVoiceDelivery({ version: settings.version, reply: settings.reply, input, state: 'approved', available: true });
}

function invalid(): never { throw new Error('invalid Bot voice preferences'); }
function object(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function ref(value: unknown, limit = 256): string {
  if (typeof value !== 'string' || !value || value.length > limit || value !== value.trim()
    || /[\u0000-\u001f\u007f]|:\/\//u.test(value)) invalid();
  return value;
}
function service(value: unknown): BotVoice['service'] {
  const input = object(value, ['source', 'profileId', 'accountScope']);
  if (input.source === 'provider') return { source: 'provider', profileId: ref(input.profileId), accountScope: ref(input.accountScope) };
  if ((input.source === 'system' || input.source === 'offline') && Object.keys(input).length === 1) return { source: input.source };
  return invalid();
}
function selection(value: unknown): AudioVoiceSelection | null {
  if (value === null) return null;
  const input = object(value, ['source', 'id', 'modelId', 'profileId']);
  const id = ref(input.id, 512);
  if (input.source === 'provider') return { source: 'provider', id, profileId: ref(input.profileId), modelId: input.modelId === null ? null : ref(input.modelId) };
  if (input.profileId !== undefined) invalid();
  if (input.source === 'offline') return { source: 'offline', id, modelId: ref(input.modelId) };
  if (input.source === 'system' && input.modelId === undefined) return { source: 'system', id };
  return invalid();
}

/** Canonical field order also makes a no-op save a no-op on disk. */
export function parseBotVoice(value: unknown): BotVoice {
  const input = object(value, ['version', 'reply', 'service', 'modelId', 'voice', 'rate']);
  if (input.version !== 1 || (input.reply !== 'follow' && input.reply !== 'voice' && input.reply !== 'text')) invalid();
  const prefs: BotVoice = { version: 1, reply: input.reply };
  if (input.service !== undefined) prefs.service = service(input.service);
  if (input.modelId !== undefined) prefs.modelId = input.modelId === null ? null : ref(input.modelId);
  if (input.voice !== undefined) prefs.voice = selection(input.voice);
  if (input.rate !== undefined) {
    if (typeof input.rate !== 'number' || !Number.isFinite(input.rate) || input.rate < 0.5 || input.rate > 2) invalid();
    prefs.rate = input.rate;
  }
  return prefs;
}

export function sameBotVoice(a = defaultBotVoice, b = defaultBotVoice): boolean {
  return JSON.stringify(parseBotVoice(a)) === JSON.stringify(parseBotVoice(b));
}

/** Resolve at use time. Never write back a resolved snapshot or relax a pinned voice. */
export function resolveBotVoice(global: AudioConfigurationV4, prefs: BotVoice, accountScope?: string) {
  const { service, modelId, voice } = prefs;
  const inherited = service?.source ?? global.speech.source;
  const source = inherited === 'automatic' && modelId ? 'offline' : inherited;
  const speech = { ...global.speech, source, voice: voice === undefined ? global.speech.voice : voice };
  if (service?.source === 'provider') {
    speech.cloud = { binding: 'explicit_profile', profileId: service.profileId, modelId: global.speech.cloud.modelId };
  }
  if (modelId !== undefined) {
    if (source === 'provider') speech.cloud = { ...speech.cloud, modelId };
    else if (source === 'offline' || source === 'automatic') speech.offlineModelId = modelId;
  }
  const configuration = { ...global, speech, rate: prefs.rate ?? global.rate };
  const issue = service?.source === 'provider' && service.accountScope !== accountScope ? 'account'
    : source === 'provider' && configuration.rate !== 1 ? 'rate'
    : source === 'system' && modelId ? 'model' : undefined;
  return { configuration, issue };
}
