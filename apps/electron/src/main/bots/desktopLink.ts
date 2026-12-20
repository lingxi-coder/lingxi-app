import type { Rtdb } from '@lingxi/bridge-client/remote';
import { DeviceKeys } from '../../../../web/src/remote/deviceKey.js';
import { ViewerConnection } from '../../../../web/src/remote/viewerConnection.js';

// Loaded only after local consent. Never reuse the browser's persistent identity.
export function createDesktopLink(uid: string, hostId: string, rtdb: Rtdb, deviceName: string, appVersion: string) {
  return new ViewerConnection({
    uid, hostId, rtdb, deviceName, appVersion,
    keys: new DeviceKeys(), desktopOnly: true, forceTunnel: true
  });
}
