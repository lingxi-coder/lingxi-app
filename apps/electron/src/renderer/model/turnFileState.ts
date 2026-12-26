import { parseTurnFileState, TURN_FILE_LIMITS, turnFileKeyBytes, type TurnFileKey, type TurnFileState } from '@lingxi/bridge-client/protocol';
import type { GitApi, GitScope } from '../../shared/git';

interface Pending {
  key: TurnFileKey;
  bytes: number;
  revision?: string;
  writing: boolean;
  result: Promise<TurnFileState>;
  resolve(result: TurnFileState | Promise<TurnFileState>): void;
}
interface Pool {
  pending: Map<string, Pending>;
  queued: Map<string, Pending[]>;
}
const pools = new WeakMap<GitApi, Pool>();
const unavailable: TurnFileState = { turnAction: 'unavailable' };

async function readBatch(git: GitApi, scope: GitScope, batch: Pending[]) {
  const entries = batch.map(entry => entry.key);
  try {
    const response = entries.length === 1
      ? [await git.request(scope, { kind: 'turnFiles', ...entries[0], action: 'state' })]
      : (await git.request(scope, { kind: 'turnFileStates', entries })).turnStates;
    if (response?.length !== entries.length) throw new Error('Invalid snapshot batch');
    const states = response.map(parseTurnFileState);
    batch.forEach((entry, index) => entry.resolve(states[index]));
  } catch {
    batch.forEach(entry => entry.resolve(unavailable));
  }
}

function enqueue(pool: Pool, git: GitApi, scope: GitScope, entry: Pending) {
  const owner = JSON.stringify([scope.projectPath, scope.sessionId]);
  const queued = pool.queued.get(owner);
  if (queued) { queued.push(entry); return; }
  const queue = [entry];
  pool.queued.set(owner, queue);
  queueMicrotask(() => {
    pool.queued.delete(owner);
    let batch: Pending[] = [];
    let ids = 0, bytes = 0;
    for (const next of queue) {
      if (batch.length >= TURN_FILE_LIMITS.entries || ids + next.key.ids.length > TURN_FILE_LIMITS.ids
        || bytes + next.bytes > TURN_FILE_LIMITS.totalBytes) {
        void readBatch(git, scope, batch);
        batch = [];
        ids = bytes = 0;
      }
      ids += next.key.ids.length;
      bytes += next.bytes;
      batch.push(next);
    }
    void readBatch(git, scope, batch);
  });
}

async function mutate(git: GitApi, scope: GitScope, key: TurnFileKey, action: 'undo' | 'redo') {
  const request = { kind: 'turnFiles' as const, ...key };
  try {
    const result = parseTurnFileState(await git.request(scope, { ...request, action }));
    if (result.turnAction !== 'conflict') return result;
  } catch { /* A lost reply can follow a successful write. Read its current direction. */ }
  try { return parseTurnFileState(await git.request(scope, { ...request, action: 'state' })); }
  catch { return unavailable; }
}

/** Share only in-flight work. Remounts during a mutation follow that writer,
 * and an older pending read cannot overwrite its result. */
export function turnFileState(git: GitApi, scope: GitScope, key: TurnFileKey,
  revision?: string, action?: 'undo' | 'redo'): Promise<TurnFileState> {
  const bytes = turnFileKeyBytes(key);
  if (bytes === undefined) return Promise.resolve(unavailable);
  let pool = pools.get(git);
  if (!pool) {
    pool = { pending: new Map(), queued: new Map() };
    pools.set(git, pool);
  }
  const id = JSON.stringify([scope.projectPath, scope.sessionId, key.snapshot, key.ids]);
  const prior = pool.pending.get(id);
  if (prior && (prior.writing || (!action && revision === prior.revision))) return prior.result;

  let resolve!: Pending['resolve'];
  const result = new Promise<TurnFileState>(done => { resolve = done; });
  const entry = { key, bytes, revision, writing: !!action, result, resolve };
  pool.pending.set(id, entry);
  void result.then(() => {
    if (pool.pending.get(id) === entry) pool.pending.delete(id);
  });
  prior?.resolve(result);
  if (action) resolve(mutate(git, scope, key, action));
  else enqueue(pool, git, scope, entry);
  return result;
}
