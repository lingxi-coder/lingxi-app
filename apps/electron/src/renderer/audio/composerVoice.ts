import type { AudioConfigurationV4 } from '../../shared/generatedAudioConfiguration';
import type { NativeAudioSnapshot } from '../../shared/nativeAudio';
import type { ProviderAccountSnapshot } from '../../shared/providerAccounts';
import { audioConversationGate, audioFeatureGate, dictationGate, quotaGuidance, type AudioSetupGuidance } from './audioFeatureGate';
import { voiceAccountName, voiceSelection } from './voiceAccounts';
import { tr } from '../i18n/locale';

type Operation = NonNullable<AudioSetupGuidance['quotaOperation']>;
export type FlowOperation = { kind: 'recognition' | 'speech'; selectionKey: string };
export type ComposerGuidance = AudioSetupGuidance & {
  dictation?: { key: string; accountName?: string };
  gateKey?: string;
};

/** Resolve a single snapshot for admission, active operations and the two UI surfaces. */
export function composerVoice(voice: AudioConfigurationV4, snapshot: NativeAudioSnapshot,
  directory: ProviderAccountSnapshot | undefined, sessionId: string | null, lastOperation?: FlowOperation['kind']) {
  const dictation = dictationGate(voice, snapshot, directory);
  const { checked } = dictation;
  let conversation = audioConversationGate(voice, checked);
  // A shared account can exhaust both routes at once. Attribute the alert
  // to the operation in progress and retain that label through teardown.
  if (lastOperation === 'speech' && conversation.quotaOperation === 'recognition' && checked.providerIssues?.speech === 'quota_exhausted') {
    const output = audioFeatureGate(voice, checked, 'speak');
    if (output.quotaOperation) conversation = output;
  }
  const speech = voiceSelection(voice.speech, checked, directory);
  const realtime = voiceSelection(voice.conversation, checked, directory);
  const selectionKeys = { recognition: dictation.selectionKey, speech: speech.key, realtime: realtime.key };
  const accountName = (operation: Operation) => {
    if (operation === 'recognition') return dictation.accountName();
    const selection = operation === 'realtime' ? realtime : speech;
    return voiceAccountName(directory, selection.profile, checked.quotaScopes?.[operation] ?? selection.scope);
  };
  const gateKey = (operation?: Operation) => operation && JSON.stringify([
    sessionId, operation, selectionKeys[operation], checked.quotaScopes?.[operation],
  ]);
  const inputBlock = gateKey(dictation.gate.quotaOperation);
  const flowBlock = gateKey(conversation.quotaOperation);
  return {
    dictation, conversation, selectionKeys, accountName, inputBlock, flowBlock,
    matches: (run: FlowOperation) => run.selectionKey === selectionKeys[run.kind],
    // Preview recovery may clear a blocked tap or automatic announcement,
    // but never a separate runtime failure, even with the same title.
    fromGate(guide: AudioSetupGuidance | null): ComposerGuidance | null {
      return guide && { ...guide, gateKey: gateKey(guide.quotaOperation) };
    },
    clearRecovered(guide: ComposerGuidance | null) {
      return guide?.gateKey && guide.gateKey !== inputBlock && guide.gateKey !== flowBlock ? null : guide;
    },
    quotaDetail(operation: Operation) {
      const guide = quotaGuidance(operation);
      return [tr(guide.operationKey!), tr(guide.titleKey), accountName(operation)].filter(Boolean).join(' · ');
    },
  };
}
