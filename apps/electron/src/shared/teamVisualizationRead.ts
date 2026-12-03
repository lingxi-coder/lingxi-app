export function isVisualizationRead(request: Record<string, unknown>): boolean {
  const action = (request.request as { action?: unknown } | null)?.action;
  return request.action === 'teamVisualization' && (action === 'open' || action === 'readPart');
}
