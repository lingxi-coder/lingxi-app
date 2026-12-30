// Share the build-time literal with the Teams UI in all three Electron processes.
import { teamsFeatures } from '../../../../packages/teams/releaseFeatures.js';

declare const __LINGXI_INTERNAL_BUILD__: boolean;
export const publicDesktop = typeof __LINGXI_INTERNAL_BUILD__ !== 'undefined'
  ? __LINGXI_INTERNAL_BUILD__ !== true
  : !(typeof process !== 'undefined' && process.env?.NODE_TEST_CONTEXT);

export const desktopFeatures = teamsFeatures;

export function requireLocalApps(): void {
  if (!desktopFeatures.localApps) throw new Error('LOCAL_APP_UNAVAILABLE');
}
