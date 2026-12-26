import type { VoiceOverlayView } from '../../../shared/voiceOverlay.js';
import { voiceFlowDetail } from '../../audio/flow/controller.js';
import type { VoiceFlowPhase, VoiceFlowState } from '../../audio/flow/controller.js';
import { currentLocale, tr } from '../../i18n/locale.js';

function phaseLabel(phase: VoiceFlowPhase): string {
  switch (phase) {
    case 'requestingPermission':
      return tr('permission_request_title');
    case 'configurationRequired':
      return tr('voice_status_config_required');
    case 'listening':
      return tr('voice_status_listening');
    case 'recognizing':
      return tr('voice_status_recognizing');
    case 'thinking':
      return tr('voice_flow_thinking_label');
    case 'speaking':
      return tr('voice_status_speaking');
    case 'interrupting':
      return tr('desktop_flow_phase_interrupting');
    case 'paused':
      return tr('desktop_flow_phase_paused');
    case 'failed':
      return tr('desktop_flow_phase_retry');
    default:
      return tr('voice_flow_mode_label');
  }
}

function orbLabel(phase: VoiceFlowPhase): string {
  switch (phase) {
    case 'listening':
    case 'recognizing':
    case 'interrupting':
      return tr('desktop_flow_orb_finish');
    case 'thinking':
    case 'speaking':
      return tr('desktop_flow_orb_interrupt');
    case 'configurationRequired':
    case 'failed':
      return tr('desktop_flow_orb_retry');
    case 'paused':
      return tr('desktop_flow_orb_start');
    default:
      return tr('voice_flow_mode_label');
  }
}

function footerLabel(phase: VoiceFlowPhase): string {
  switch (phase) {
    case 'speaking':
      return tr('desktop_flow_footer_speaking');
    case 'thinking':
      return tr('desktop_flow_footer_thinking');
    case 'interrupting':
      return tr('desktop_flow_footer_interrupting');
    case 'configurationRequired':
      return tr('desktop_flow_footer_configuration');
    case 'failed':
      return tr('desktop_flow_footer_failed');
    default:
      return tr('desktop_flow_footer_relisten');
  }
}

/** The voice conversation as the overlay at the top of the screen shows it. */
export function voiceOverlayView({ state, duplex = false, realtimeTurnBased = false, recordedTurn = false }: {
  state: VoiceFlowState;
  duplex?: boolean;
  realtimeTurnBased?: boolean;
  recordedTurn?: boolean;
}): VoiceOverlayView {
  const { phase } = state;
  const stopped = phase === 'configurationRequired' || phase === 'failed' || phase === 'paused';
  const handsFree = duplex && !stopped;
  const processing = realtimeTurnBased && (phase === 'thinking' || phase === 'speaking');
  const hint = recordedTurn ? tr('audio_send_recording')
    : stopped ? footerLabel(phase)
    : handsFree ? tr('audio_duplex_hint')
    : realtimeTurnBased ? tr('desktop_flow_turn_based_hint')
    : footerLabel(phase);
  return {
    phase,
    language: currentLocale(),
    label: tr('voice_flow_mode_label'),
    title: recordedTurn ? tr('audio_send_recording') : realtimeTurnBased ? tr('audio_realtime_conversation') : tr('audio_agent_conversation'),
    status: phaseLabel(phase),
    detail: voiceFlowDetail(state) || hint,
    orbLabel: handsFree ? tr('audio_duplex_hint') : recordedTurn ? tr('audio_send_recording')
      : processing ? tr('desktop_flow_turn_based_processing') : orbLabel(phase),
    orbEnabled: !recordedTurn && !handsFree && !processing,
    retryVisible: stopped && !recordedTurn,
    retryLabel: tr('common_retry'),
    settingsLabel: tr('audio_guide_settings'),
    closeLabel: tr('voice_close_flow_mode_a11y'),
  };
}
