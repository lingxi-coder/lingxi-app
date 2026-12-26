import { contextBridge, ipcRenderer } from 'electron';
import type { VoiceOverlayAction, VoiceOverlayView } from '../shared/voiceOverlay.js';
import { CH_VOICE_OVERLAY_LEVEL, CH_VOICE_OVERLAY_PRESS, CH_VOICE_OVERLAY_VIEW } from '../shared/voiceOverlayPage.js';

const api = {
  onView: (listener: (view: VoiceOverlayView | null) => void): void => {
    ipcRenderer.on(CH_VOICE_OVERLAY_VIEW, (_event, view: VoiceOverlayView | null) => listener(view));
  },
  onLevel: (listener: (level: number) => void): void => {
    ipcRenderer.on(CH_VOICE_OVERLAY_LEVEL, (_event, level: number) => listener(level));
  },
  press: (action: VoiceOverlayAction): void => ipcRenderer.send(CH_VOICE_OVERLAY_PRESS, action),
};

export type VoiceOverlayPageApi = typeof api;

contextBridge.exposeInMainWorld('voiceOverlay', api);
