import { desktopFeatures, requireLocalApps } from '../../shared/releaseFeatures.js';

/** Also guard generic Dataset IPC. Native task approval has its own trusted entry point. */
export function assertDesktopDatasetRequest(input: Record<string, unknown>): void {
  if (!desktopFeatures.cloudDatasets) throw new Error('DATA_UNAVAILABLE');
  // Worker operations carry a main-process execution proof. The renderer
  // may issue conversationData decisions, never a worker request.
  if (input.action === 'botDataset' || input.action === 'botDataOffers' || input.action === 'botDataOperation') {
    throw new Error('DATA_ACCESS_REQUIRED');
  }
  if (input.action === 'teamVisualization') {
    const action = (input.request as { action?: unknown } | undefined)?.action;
    if (action === 'claimAppAction' || action === 'finishAppAction') requireLocalApps();
  }
  const command = input.command as { action?: string; mode?: string; plan?: { executor?: string } } | undefined;
  if (command?.plan?.executor === 'localAppAgent') requireLocalApps();
  if (!desktopFeatures.localProviders && command && (
    ['registerProvider', 'updateProvider', 'removeProvider', 'publishCapture',
      'openLive', 'liveHost', 'liveAnswer', 'liveStatus', 'liveClose'].includes(command.action ?? '')
    || (command.action === 'create' && command.mode === 'live')
  )) throw new Error('DATA_UNAVAILABLE');
}
