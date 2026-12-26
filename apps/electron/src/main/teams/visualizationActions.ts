import type { LocalAppHost } from '../local-apps/host.js';

type Apps = Pick<LocalAppHost, 'mcpTools' | 'mcpCall'>;
type Scope = { teamId: string; conversationId: string; owner: string; appId: string; releaseDigest: string; tool: string };
type Claim = {
  job: string; lease: string; tool: string; record: string; partition: string; revision: number;
  actor: string; changes: Record<string, string>;
};
type Result = 'applied' | 'conflict' | 'rejected';
const identifier = /^[A-Za-z0-9_-]{1,64}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const ownerId = /^[^/\u0000-\u001f\u007f]{1,128}$/u;

export function parseVisualizationActionScopes(raw: string): Scope[] {
  const scopes: Scope[] = JSON.parse(raw);
  if (!Array.isArray(scopes) || scopes.length > 16) throw new Error('Invalid visualization action scopes');
  for (const scope of scopes) {
    const { teamId, conversationId, owner, appId, releaseDigest, tool } = scope;
    if (![teamId, conversationId, appId].every(id => typeof id === 'string' && identifier.test(id))
        || typeof owner !== 'string' || !ownerId.test(owner) || typeof releaseDigest !== 'string' || !sha256.test(releaseDigest)
        || typeof tool !== 'string' || !/^app_[a-f0-9]{64}$/u.test(tool)) throw new Error('Invalid visualization action scope');
  }
  return scopes;
}

export type ActionWorker = {
  apps: Apps;
  account(): { uid: string; epoch: number } | undefined;
  command<T>(uid: string, body: Record<string, unknown>, signal: AbortSignal): Promise<T>;
};

export async function dispatchVisualizationAction(scope: Scope, worker: ActionWorker, stop: AbortSignal): Promise<void> {
  const account = worker.account();
  if (!account || account.uid !== scope.owner || stop.aborted) return;
  const current = () => {
    const value = worker.account();
    return !stop.aborted && value?.uid === account.uid && value.epoch === account.epoch;
  };
  const allowed = (id: string, release: string) => current() && id === scope.appId && release === scope.releaseDigest;
  const tool = worker.apps.mcpTools(allowed, 'visualization').find(item => item.name === scope.tool);
  if (!tool) return;
  const { teamId, conversationId, appId, releaseDigest } = scope;
  const signal = AbortSignal.any([stop, AbortSignal.timeout(10_000)]);
  const send = <T>(request: Record<string, unknown>) => worker.command<T>(account.uid, {
    action: 'teamVisualization', request: { teamId, conversationId, appId, releaseDigest, ...request },
  }, signal);
  const { action } = await send<{ action: Claim | null }>({ action: 'claimAppAction', tool: tool.name });
  if (!action || !current() || signal.aborted || action.tool !== tool.name) return;
  const { job, lease, record, partition, revision, actor, changes } = action;
  if (![job, lease, record].every(id => identifier.test(id)) || !ownerId.test(actor) || !Number.isSafeInteger(revision)
      || revision < 1 || typeof partition !== 'string' || !changes || typeof changes !== 'object') {
    throw new Error('Invalid visualization action');
  }
  const reply = await worker.apps.mcpCall({ name: tool.name, arguments: { operation: job, record, partition, revision, actor, changes } },
    signal, JSON.stringify(tool), allowed, 'visualization');
  const result = reply.structuredContent?.status as Result | undefined;
  if (!current() || signal.aborted || reply.isError || !result || !['applied', 'conflict', 'rejected'].includes(result)) return;
  await send({ action: 'finishAppAction', job, lease, result });
}

export function startVisualizationActions(scopes: Scope[], worker: ActionWorker, report: () => void): () => void {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      for (const scope of scopes) {
        if (stop.signal.aborted) return;
        await dispatchVisualizationAction(scope, worker, stop.signal).catch(() => { if (!stop.signal.aborted) report(); });
      }
    } finally {
      if (!stop.signal.aborted) {
        timer = setTimeout(() => void poll(), 1500);
        timer.unref();
      }
    }
  }
  void poll();
  return () => { stop.abort(); clearTimeout(timer); };
}
