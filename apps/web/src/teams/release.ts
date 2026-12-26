import { teamsFeatures } from '../../../../packages/teams/releaseFeatures.js';

export function allowRemoteMethod(method: string, features = teamsFeatures): boolean {
  return features.localApps || !method.startsWith('apps.');
}

// Keep access to cloud records through an existing conversation grant,
// independent of the management UI and provider registration endpoints.
export function allowDatasetRequest(body: Record<string, unknown>, features = teamsFeatures): boolean {
  if (features.datasetManagement && features.localProviders) return true;
  if (!features.cloudDatasets) return false;
  if (body.action !== undefined) {
    return body.action === 'teamVisualization' || body.action === 'conversationData' ||
      body.action === 'render' || (body.action === 'page' && (body.request as { action?: string })?.action === 'describe');
  }
  const action = (body.command as { action?: string })?.action;
  if (action === 'discover') return true;
  return !!body.via && !!action && ['describe', 'list', 'read', 'openSnapshot', 'openReport', 'queryLive', 'put'].includes(action);
}

// Only parsed routes reach this check. Bot handoffs live under market/bot/
// and must continue working when the application catalog is unavailable.
export function allowOpenRoute(route: string, features = teamsFeatures): boolean {
  if (!features.localApps && (route.startsWith('apps/') || route === 'settings/apps'
    || route === 'settings/local-apps' || (route.startsWith('market/') && !route.startsWith('market/bot/')))) return false;
  return features.datasetManagement || !/^settings\/(?:datasets?|data-providers|data-sources)$/u.test(route);
}
