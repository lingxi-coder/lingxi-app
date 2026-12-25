import type { NativeRealtimeAudioState } from './realtimeAudio.js';

/** Main renderer → main: the state to show, or null when the conversation ended. */
export const CH_VOICE_OVERLAY_UPDATE = 'lingxi:voice-overlay:update';
/** Main → main renderer: a button of the overlay was pressed. */
export const CH_VOICE_OVERLAY_ACTION = 'lingxi:voice-overlay:action';
/** Main ↔ overlay page. */
export const CH_VOICE_OVERLAY_VIEW = 'lingxi:voice-overlay:view';
export const CH_VOICE_OVERLAY_LEVEL = 'lingxi:voice-overlay:level';
export const CH_VOICE_OVERLAY_PRESS = 'lingxi:voice-overlay:press';

export type VoiceOverlayPhase = NativeRealtimeAudioState['phase'];
const PHASES: readonly VoiceOverlayPhase[] = ['requestingPermission', 'configurationRequired', 'listening',
  'recognizing', 'thinking', 'speaking', 'interrupting', 'paused', 'failed'];

export type VoiceOverlayAction = 'orb' | 'retry' | 'settings' | 'close';
const ACTIONS: readonly VoiceOverlayAction[] = ['orb', 'retry', 'settings', 'close'];

const TEXT_FIELDS = ['language', 'label', 'title', 'status', 'detail', 'orbLabel', 'retryLabel', 'settingsLabel', 'closeLabel'] as const;

/** Everything the overlay shows, already translated: its page holds no catalog and no app state. */
export type VoiceOverlayView = Record<typeof TEXT_FIELDS[number], string> & {
  phase: VoiceOverlayPhase;
  orbEnabled: boolean;
  retryVisible: boolean;
};

const MAX_TEXT = 600;

export function parseVoiceOverlayView(value: unknown): VoiceOverlayView {
  const input = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const phase = PHASES.find(item => item === input['phase']);
  if (!phase || typeof input['orbEnabled'] !== 'boolean' || typeof input['retryVisible'] !== 'boolean') {
    throw new Error('Invalid voice overlay state');
  }
  const text = Object.fromEntries(TEXT_FIELDS.map(field => {
    const item = input[field];
    if (typeof item !== 'string') throw new Error('Invalid voice overlay state');
    return [field, item.slice(0, MAX_TEXT)];
  })) as Record<typeof TEXT_FIELDS[number], string>;
  return { ...text, phase, orbEnabled: input['orbEnabled'], retryVisible: input['retryVisible'] };
}

export function isVoiceOverlayAction(value: unknown): value is VoiceOverlayAction {
  return ACTIONS.some(action => action === value);
}
