// Share the build-time literal with the Teams UI in all three Electron processes.
import { teamsFeatures } from '../../../../packages/teams/releaseFeatures.js';

export const desktopFeatures = teamsFeatures;

export function requireLocalApps(): void {
  if (!desktopFeatures.localApps) throw new Error('LOCAL_APP_UNAVAILABLE');
}
