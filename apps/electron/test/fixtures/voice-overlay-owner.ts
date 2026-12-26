import { contextBridge, ipcRenderer } from 'electron';
import { CH_VOICE_OVERLAY_ACTION, CH_VOICE_OVERLAY_UPDATE } from '../../src/shared/voiceOverlay.js';

document.addEventListener('visibilitychange', () => ipcRenderer.send('fixture:visibility', document.hidden));
const actions: string[] = [];
ipcRenderer.on(CH_VOICE_OVERLAY_ACTION, (_event, action: string) => actions.push(action));
contextBridge.exposeInMainWorld('owner', {
  update: (view: unknown) => ipcRenderer.send(CH_VOICE_OVERLAY_UPDATE, view),
  actions: () => [...actions],
});
