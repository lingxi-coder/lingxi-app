export function isVisualizationRead(request: Record<string, unknown>): boolean {
  if (request.action === 'conversationData') return (request.request as { action?: unknown } | null)?.action === 'list';
  if (request.action !== 'teamVisualization') return false;
  const visualization = request.request as { action?: unknown; request?: { action?: unknown } | null } | null;
  if (visualization?.action === 'open' || visualization?.action === 'readPart') return true;
  const action = visualization?.request?.action;
  return visualization?.action === 'data' && (action === 'read' || action === 'changes');
}
