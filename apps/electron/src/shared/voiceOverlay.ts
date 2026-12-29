import type { NativeRealtimeAudioState } from './realtimeAudio.js';

/** Main renderer → main: the state to show, or null when the conversation ended. */
export const CH_VOICE_OVERLAY_UPDATE = 'lingxi:voice-overlay:update';
/** Main → main renderer: a button of the overlay was pressed. */
export const CH_VOICE_OVERLAY_ACTION = 'lingxi:voice-overlay:action';

export type VoiceOverlayPhase = NativeRealtimeAudioState['phase'] | 'checking';
const PHASES: readonly VoiceOverlayPhase[] = ['checking', 'requestingPermission', 'configurationRequired', 'listening',
  'recognizing', 'thinking', 'speaking', 'interrupting', 'paused', 'failed'];

export type VoiceOverlayAction = 'orb' | 'retry' | 'close';
const ACTIONS: readonly VoiceOverlayAction[] = ['orb', 'retry', 'close'];

const TEXT_FIELDS = ['language', 'label', 'title', 'status', 'detail', 'orbLabel', 'retryLabel', 'closeLabel'] as const;

/** Everything the overlay shows, already translated: its page holds no catalog and no app state. */
export type VoiceOverlayView = Record<typeof TEXT_FIELDS[number], string> & {
  ownerLabel?: string;
  phase: VoiceOverlayPhase;
  orbEnabled: boolean;
  retryVisible: boolean;
};

const MAX_TEXT = 600;

// Preserve both names even when the project is very long. Never pass a path
// or an unbounded session title into the global window.
export function flowOwnerLabel(project: string, title: string) {
  const clip = (value: string, limit: number) => {
    const points = Array.from(value.trim());
    return points.length > limit ? points.slice(0, limit - 1).join('') + '…' : value.trim();
  };
  return [clip(project, 32), clip(title, 46)].filter(Boolean).join(' · ');
}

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
  const ownerLabel = typeof input['ownerLabel'] === 'string'
    ? input['ownerLabel'].replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 160) : '';
  return { ...text, ...(ownerLabel ? { ownerLabel } : {}), phase, orbEnabled: input['orbEnabled'], retryVisible: input['retryVisible'] };
}

export function isVoiceOverlayAction(value: unknown): value is VoiceOverlayAction {
  return ACTIONS.some(action => action === value);
}
