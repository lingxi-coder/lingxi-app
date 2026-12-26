import { audioAccountIssue, type AudioAccountIssue } from '../../shared/audioAccountIssue';
import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration';
import type { NativeAudioSnapshot } from '../../shared/nativeAudio';
import type { ProviderAccountSnapshot } from '../../shared/providerAccounts';
import { tr } from '../i18n/locale';
import { knownVoiceQuotaExhausted, voiceAccountName } from './voiceAccounts';

export interface BotVoiceProblem {
  code: AudioAccountIssue | 'missing_model' | 'account' | 'rate';
  accountName?: string;
}

export function botVoiceProblemLabel({ code, accountName }: BotVoiceProblem) {
  const label = code === 'missing_model' ? tr('desktop_audio_gate_missing_model')
    : code === 'account' ? tr('bots_voice_account')
    : code === 'rate' ? tr('desktop_voice_cloud_rate') : tr('desktop_flow_cloud_' + code);
  return accountName ? label + ' · ' + accountName : label;
}

// Read only speech. A blocked or still-loading input account must never delay
// a rejection or supply its identity to the Bot's output account.
export function botSpeechPreview(configuration: AudioConfigurationV4): AudioConfigurationV4 {
  return { ...configuration, recognition: { ...configuration.recognition, source: 'system' },
    conversation: { ...configuration.conversation, mode: 'agent' } };
}

export function botVoiceProblem(
  configuration: AudioConfigurationV4, snapshot: NativeAudioSnapshot,
  directory?: ProviderAccountSnapshot, fromPreview = false, failure?: unknown,
): BotVoiceProblem | undefined {
  const { speech } = configuration;
  const error = audioAccountIssue(failure instanceof Error ? failure.message : failure);
  if (speech.source !== 'provider' && speech.source !== 'automatic') return;
  const follow = speech.source === 'automatic' || speech.cloud.binding === 'follow_session';
  const profile = follow ? snapshot.sessionContext?.profileId ?? null : speech.cloud.profileId;
  const scope = follow ? snapshot.sessionContext?.accountScope : undefined;
  const exact = profile?.startsWith('account.');
  const known = speech.source === 'provider' && knownVoiceQuotaExhausted(directory, profile, scope);
  const reported = fromPreview && (speech.source === 'provider' || !speech.voice || speech.voice.source === 'provider')
    ? snapshot.providerIssues?.speech : undefined;
  const code = known ? 'quota_exhausted' : error ?? reported;
  if (code) {
    const verified = !known && fromPreview && !exact ? snapshot.quotaScopes?.speech : undefined;
    return { code, accountName: voiceAccountName(directory, profile, verified ?? scope) };
  }
  if (speech.source === 'provider' && exact && !follow && directory &&
      !directory.accounts.some(row => row.enabled && row.credentialRef.storeScope === directory.storeScope
        && 'account.' + row.accountId === profile)) return { code: 'accounts_unavailable' };
  if (fromPreview && speech.source === 'provider' && speech.cloud.modelId) {
    const capability = snapshot.providerCapabilities?.find(item => item.kind === 'speech' && item.profileId === profile);
    if (capability && !capability.modelIds.includes(speech.cloud.modelId)) return { code: 'missing_model' };
  }
}
