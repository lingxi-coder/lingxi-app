import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreLocalAppStore } from '../src/main/local-apps/coreStore';
import { LocalAppCoreClient } from '../src/main/local-apps/coreClient';
import { LocalAppMcpManager } from '../src/main/local-apps/mcp';
import { LocalAppRuntime } from '../src/main/local-apps/runtime';
import { startVisualizationActions } from '../src/main/teams/visualizationActions';

const file = process.argv[2]!;
assert.ok(file);
assert.equal((await fs.stat(file)).mode & 0o077, 0);
const fixture = JSON.parse(await fs.readFile(file, 'utf8'));
const { origin, teamId, conversationId, owner } = fixture;
assert.match(origin, /^https:\/\/lx-release-qa-[a-f0-9]{7,12}\.web\.app$/u);
for (const value of [teamId, conversationId, owner]) assert.match(value, /^[A-Za-z0-9_-]{8,64}$/u);
assert.equal(fixture.oracleAddress, '127.0.0.1');
const binary = process.env.LINGXI_LOCAL_APP_CORE_BIN;
assert.ok(binary, 'Set LINGXI_LOCAL_APP_CORE_BIN to the candidate Release bridge-server');
const root = await fs.mkdtemp(join(tmpdir(), 'lingxi-qa-action-'));
const core = new LocalAppCoreClient(binary, root);
const store = new CoreLocalAppStore(join(root, 'local-apps/v2'), core);
const manager = new LocalAppMcpManager();
const runtime = new LocalAppRuntime(store, () => {}, { mcp: manager });
let stop: (() => void) | undefined;
try {
  const source = fileURLToPath(new URL('../../../scripts/tests/release-workflow/local-app/', import.meta.url));
  await fs.mkdir(store.importsRoot, { recursive: true });
  const staged = join(store.importsRoot, randomUUID());
  await fs.mkdir(staged, { mode: 0o700 });
  for (const name of ['lingxi-app.json', 'index.html', 'tools.py']) await fs.copyFile(join(source, name), join(staged, name));
  const row = await store.publish({ staged_path: staged,
    publication: { requestId: randomUUID(), sourceDirectory: source, authoringSessionId: randomUUID() } });
  assert.ok(row.releaseDigest);
  row.grants = row.manifest.capabilities ?? [];
  await store.save(row);
  const data = store.dataPath(row.id);
  await fs.mkdir(data, { recursive: true, mode: 0o700 });
  const { token, ...appSettings } = fixture;
  await fs.writeFile(join(data, 'fixture.json'), JSON.stringify(appSettings), { mode: 0o600 });
  await runtime.start(row.id);
  assert.ok(!manager.tools().some(tool => tool.description?.includes('apply_review')));
  const allowed = (id: string, release: string) => id === row.id && release === row.releaseDigest;
  const tool = manager.tools(allowed, 'visualization').find(tool => tool.description?.includes(' / apply_review\n'));
  assert.ok(tool, 'The holder of the reviewed Local App release must see its action');
  const scope = { teamId, conversationId, owner, appId: row.id, releaseDigest: row.releaseDigest, tool: tool.name };
  stop = startVisualizationActions([scope], {
    apps: { mcpCall: manager.call.bind(manager), mcpTools: manager.tools.bind(manager) },
    account: () => ({ uid: owner, epoch: 1 }),
    async command<T>(uid: string, body: Record<string, unknown>, signal: AbortSignal) {
      assert.equal(uid, owner);
      const response = await fetch(origin + '/v1/teams/visualizations', {
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(body.request), method: 'POST', redirect: 'error', signal,
      });
      if (response.status === 403) return { action: null } as T; // The scoped policy may still be propagating.
      if (!response.ok) throw new Error('Stage action request failed: ' + response.status);
      return response.json() as Promise<T>;
    },
  }, () => console.error('Stage Local App action attempt will retry'));
  console.log(JSON.stringify(scope));
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  stop?.();
  await runtime.dispose();
  await manager.dispose();
  await core.dispose();
  await fs.rm(root, { recursive: true, force: true });
}
