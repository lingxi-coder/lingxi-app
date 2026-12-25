// Main ↔ overlay page. Apart from `voiceOverlay.ts`, which the main window's
// preload uses: two sandboxed preloads must not share a runtime module.
export const CH_VOICE_OVERLAY_VIEW = 'lingxi:voice-overlay:view';
export const CH_VOICE_OVERLAY_LEVEL = 'lingxi:voice-overlay:level';
export const CH_VOICE_OVERLAY_PRESS = 'lingxi:voice-overlay:press';
