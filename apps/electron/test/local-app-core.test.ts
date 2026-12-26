import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { LocalAppCoreClient, type LocalAppCoreTransport } from '../src/main/local-apps/coreClient.ts';
import { CoreLocalAppStore } from '../src/main/local-apps/coreStore.ts';
import { PublicationIntents } from '../src/main/local-apps/publicationIntents.ts';

const id = 'a0123456789abcdef0123456789abcdef';
const manifest = { schema: 2, name: 'App', entry: { type: 'static', path: 'index.html' }, targets: [{ platform: 'macos', environment: 'web' }], capabilities: [] };

test('agent authorization reads the running release only once and checks fresh permissions after async work', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-agent-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requests: unknown[] = [];
  const files = [{ path: 'skills/demo/SKILL.md', sha256: 'a'.repeat(64), bytes: 4, executable: false }];
  let deleted = false;
  const store = new CoreLocalAppStore(root, { dispose: async () => {}, async request<T>(input: Record<string, unknown>) {
    requests.push(input.op);
    if (deleted) throw new Error('deleted');
    if (input.op === 'get') return { appId: id, latestRevision: 2, executionGrants: [] } as T;
    if (input.op === 'getRelease') {
      assert.equal(input.revision, 1);
      return { appId: id, revision: 1, digest: 'running', files, manifest: { ...manifest, capabilities: ['agent'] } } as T;
    }
    if (input.op === 'layout') return { sourcePath: '/source' } as T;
    throw new Error('unexpected request');
  } });
  await fs.mkdir(store.directory(id), { recursive: true });
  const save = async (grants: string[], enabled: boolean) => fs.writeFile(join(store.directory(id), 'preferences.json'),
    JSON.stringify({ grantsByDigest: { running: grants }, agent: { enabled } }));
  await save(['agent'], true);
  const current = await store.agentRevision(id, 1);
  assert.deepEqual(current.files, files);
  assert.equal(current.row.agent?.enabled, true);
  assert.equal((await store.currentAgentSettings(id, 1, 'running'))?.enabled, true);
  assert.deepEqual(requests, ['get', 'getRelease', 'layout', 'get']);
  await save(['agent'], false);
  assert.equal((await store.currentAgentSettings(id, 1, 'running'))?.enabled, false);
  await save([], true);
  assert.equal(await store.currentAgentSettings(id, 1, 'running'), undefined);
  deleted = true;
  await assert.rejects(store.currentAgentSettings(id, 1, 'running'), /deleted/);
});

test('list observes invalid preferences immediately even while the release lookup is pending', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-bad-preferences-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let delayed = Promise.resolve();
  const store = new CoreLocalAppStore(root, { dispose: async () => {}, async request<T>(input: Record<string, unknown>) {
    if (input.op === 'list') return [{ appId: id, latestRevision: 1, executionGrants: [] }] as T;
    if (input.op === 'layout') return {} as T;
    if (input.op === 'getRelease') { await delayed; return { appId: id, revision: 1, digest: 'd', manifest } as T; }
    throw new Error('unexpected request');
  } });
  assert.equal((await store.list())[0].background, false);
  await fs.mkdir(store.directory(id), { recursive: true });
  await fs.writeFile(join(store.directory(id), 'preferences.json'), '{broken');
  for (const rejectRelease of [false, true]) {
    const release = Promise.withResolvers<void>();
    delayed = release.promise;
    try { await assert.rejects(store.list(), SyntaxError); }
    finally { if (rejectRelease) release.reject(new Error('release failed')); else release.resolve(); }
  }
  await new Promise(resolve => setImmediate(resolve));
});

test('Desktop adapter uses canonical digest consent and rejects stale authoring publication', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-core-test-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls: Record<string, unknown>[] = [];
  let digest = 'first'; const executionGrants: string[] = [];
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, unknown>) => {
    calls.push(request);
    if (request.op === 'get') return { appId: id, currentRevision: 1, latestRevision: 2, name: 'App', summary: '', executionGrants, createdAtMs: 1, updatedAtMs: 2,
      authoring: { workspaceId: 'workspace-1', sourceDirectory: '/source/fixed', projectRef: { kind: 'desktopPath', path: '/source/fixed' }, authoringSessionId: 'session', appId: id } } as T;
    if (request.op === 'getRelease') return { appId: id, revision: 2, digest, manifest: { ...manifest, install: [{ command: 'npm ci' }] } } as T;
    if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
    if (request.op === 'grant') { executionGrants.push(String(request.digest)); return {} as T; }
    throw new Error('Unexpected request ' + request.op);
  } };
  const store = new CoreLocalAppStore(root, transport);
  const row = await store.get(id);
  assert.deepEqual(row.authoring, { workspaceId: 'workspace-1', sourceDirectory: '/source/fixed',
    projectRef: { kind: 'desktopPath', path: '/source/fixed' }, authoringSessionId: 'session', appId: id });
  assert.ok(row.manifest.capabilities?.includes('process'));
  row.grants.push('process'); await store.save(row);
  assert.deepEqual(executionGrants, ['first']);
  assert.equal(calls.filter(r => r.op === 'grant').length, 1);
  digest = 'changed'; await assert.rejects(store.save(row), /release changed/);
  await assert.rejects(store.publish({ id, html: 'new' }), /expectedRevision/);
  assert.ok(!calls.some(r => r.op === 'publish'));
});

test('Desktop publishes with the captured native authoring receipt over the private core channel', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-core-authoring-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceId = '11111111-2222-4333-8444-555555555555';
  const authoring = { workspaceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', sourceDirectory: '/source/app',
    projectRef: { kind: 'desktopPath' as const, path: '/source/app' },
    authoringSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff', appId: id };
  let captured: Record<string, any> | undefined;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, unknown>) => {
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'publishAuthoring') {
      captured = request;
      return { record: { appId: id, currentRevision: 1, latestRevision: 2, name: 'App', summary: '', executionGrants: [],
        createdAtMs: 1, updatedAtMs: 2, authoring }, release: { appId: id, revision: 2, digest: 'new', manifest } } as T;
    }
    if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport);
  const requestId = randomUUID();
  await store.publish({ id, name: 'App', html: '<!doctype html>', expectedRevision: 1,
    publication: { requestId, sourceDirectory: authoring.sourceDirectory, authoringSessionId: authoring.authoringSessionId },
    nativeAuthoring: { sourceId, authoring, sessionMode: 'code', ownerAppId: id, setCurrent: false } });
  assert.equal(captured?.sourceId, sourceId);
  assert.equal(captured?.sourceDirectory, authoring.sourceDirectory);
  assert.deepEqual(captured?.projectRef, authoring.projectRef);
  assert.equal(captured?.authoringSessionId, authoring.authoringSessionId);
  assert.equal(captured?.sessionMode, 'code');
  assert.equal(captured?.setCurrent, false);
  assert.equal(captured?.requestId, requestId);
  assert.equal(captured?.stagedDigest, 'd'.repeat(64));
  assert.equal(captured?.request.appId, id);
  assert.equal(captured?.request.expectedRevision, 1);
  assert.equal('authoring' in captured!.request, false);
  await assert.rejects(store.publish({ id, name: 'App', html: '<!doctype html>', expectedRevision: 1, authoring }), /requires a native authoring receipt/);
});

test('unknown native publish retains its host-owned staging for recovery', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-unknown-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const authoring = { workspaceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', sourceDirectory: '/source/app',
    projectRef: { kind: 'desktopPath' as const, path: '/source/app' },
    authoringSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff', appId: id };
  const paths: string[] = [];
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'publishAuthoring') {
      paths.push(request.request.sourcePath);
      throw Object.assign(new Error('SDK exited with unknown outcome'), { code: 'outcomeUnknown' });
    }
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport);
  const nativeAuthoring = { sourceId: '11111111-2222-4333-8444-555555555555', authoring, sessionMode: 'code' as const, ownerAppId: id, setCurrent: false };
  const publication = () => ({ requestId: randomUUID(), sourceDirectory: authoring.sourceDirectory, authoringSessionId: authoring.authoringSessionId });
  const first = publication();
  await assert.rejects(store.publish({ id, name: 'App', html: '<!doctype html>held', expectedRevision: 1, nativeAuthoring, publication: first }), /unknown outcome/);
  assert.equal(await fs.readFile(join(paths[0]!, 'index.html'), 'utf8'), '<!doctype html>held');
  const staged = join(store.importsRoot, 'tool-staging'); await fs.mkdir(staged, { recursive: true });
  await fs.writeFile(join(staged, 'index.html'), 'tool source');
  await assert.rejects(store.publish({ id, staged_path: staged, expectedRevision: 1, nativeAuthoring, publication: publication() }), /unknown outcome/);
  await assert.rejects(fs.stat(staged), /ENOENT/);
  assert.equal(await fs.readFile(join(paths[1]!, 'index.html'), 'utf8'), 'tool source');
  assert.deepEqual((await new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport).pendingPublications()).map(entry => entry.requestId).sort(),
    (await store.pendingPublications()).map(entry => entry.requestId).sort());
});

test('a completed publication whose SDK receipt disappeared cannot become a new mutation', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-lost-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID(); let writes = 0;
  const result = { record: { appId: id, currentRevision: 1, latestRevision: 1, name: 'App', summary: '', executionGrants: [], createdAtMs: 1, updatedAtMs: 2 },
    release: { appId: id, revision: 1, digest: 'd'.repeat(64), manifest } };
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'getPublication') return null as T;
    if (request.op === 'publishOnce') { writes++; return result as T; }
    if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport);
  const input = { name: 'App', html: '<p>Original</p>', publication: { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId } };
  await store.publish(input);
  await assert.rejects(store.publish(input), /committed Local App publication receipt is no longer available/);
  assert.equal(writes, 1, 'missing receipt never causes a second publish');
});

test('a pending publication rejects changed bytes or revision before any SDK mutation', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-pending-conflict-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID(), config = join(root, 'config', 'local-apps', 'v2');
  let writes = 0;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    if (request.op === 'getPublication') return null as T;
    if (request.op === 'fingerprintAuthoringPublication') {
      const bytes = await fs.readFile(join(request.sourcePath, 'index.html'));
      return { stagedDigest: createHash('sha256').update(bytes).digest('hex') } as T;
    }
    if (request.op === 'publishOnce') writes++;
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(config, transport); await fs.mkdir(store.importsRoot, { recursive: true });
  const imports = await fs.realpath(store.importsRoot), original = join(imports, 'old-input'), fixed = join(imports, `host-publish-${requestId}`);
  await fs.mkdir(original); await fs.writeFile(join(original, 'index.html'), 'original');
  const stagedDigest = createHash('sha256').update('original').digest('hex');
  const intents = new PublicationIntents(config, imports);
  await intents.capture({ requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId,
    appId: id, expectedRevision: 1, stagedDigest, sourcePath: fixed, stagingInputPath: original });
  await fs.rename(original, fixed); await intents.ready(requestId);
  const retry = join(imports, 'retry'); await fs.mkdir(retry); await fs.writeFile(join(retry, 'index.html'), 'changed');
  const publication = { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId };
  await assert.rejects(store.publish({ id, expectedRevision: 1, staged_path: retry, publication }), /conflicts/);
  await fs.writeFile(join(retry, 'index.html'), 'original');
  await assert.rejects(store.publish({ id, expectedRevision: 2, staged_path: retry, publication }), /conflicts/);
  assert.equal(writes, 0);
  assert.equal(await fs.readFile(join(fixed, 'index.html'), 'utf8'), 'original');
});

test('a committed publication recovers by its saved request and digest even after staging disappears', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-recover-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceId = randomUUID(), sessionId = randomUUID(), requestId = randomUUID();
  const authoring = { workspaceId: randomUUID(), sourceDirectory: '/source/app', projectRef: { kind: 'desktopPath' as const, path: '/source/app' }, authoringSessionId: sessionId, appId: id };
  const result = { record: { appId: id, currentRevision: 1, latestRevision: 2, name: 'App', summary: '', executionGrants: [], createdAtMs: 1, updatedAtMs: 2, authoring },
    release: { appId: id, revision: 2, digest: 'd'.repeat(64), manifest } };
  const calls: Record<string, any>[] = [];
  let first = true;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    calls.push(request);
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'getPublication') return result as T;
    if (request.op === 'publishAuthoring') {
      if (first) { first = false; throw Object.assign(new Error('connection lost after commit'), { code: 'outcomeUnknown' }); }
      return result as T;
    }
    if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const config = join(root, 'config', 'local-apps', 'v2');
  const firstStore = new CoreLocalAppStore(config, transport);
  await assert.rejects(firstStore.publish({ id, name: 'App', html: '<!doctype html>held', expectedRevision: 1,
    publication: { requestId, sourceDirectory: authoring.sourceDirectory, authoringSessionId: sessionId },
    nativeAuthoring: { sourceId, authoring, sessionMode: 'code', ownerAppId: id, setCurrent: false } }), /connection lost/);
  const before = calls.find(request => request.op === 'publishAuthoring')!;
  await fs.rm(dirname(before.request.sourcePath), { recursive: true });
  const recovered = new CoreLocalAppStore(config, transport);
  assert.equal((await recovered.pendingPublications())[0]?.requestId, requestId);
  assert.equal((await recovered.resumePublication(requestId)).id, id);
  const replay = calls.filter(request => request.op === 'publishAuthoring')[1]!;
  assert.equal(replay.replayOnly, true);
  const { replayOnly: _replayOnly, ...originalPayload } = replay;
  assert.deepEqual(originalPayload, before);
  assert.equal(calls.filter(request => request.op === 'getPublication').length, 1);
  assert.deepEqual(await recovered.pendingPublications(), []);
});

test('generic Code publication uses a durable request and rejects a changed payload under the same id', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-generic-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID(), calls: Record<string, any>[] = [];
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    calls.push(request);
    if (request.op === 'fingerprintAuthoringPublication') {
      const bytes = await fs.readFile(join(request.sourcePath, 'index.html'));
      return { stagedDigest: createHash('sha256').update(bytes).digest('hex') } as T;
    }
    if (request.op === 'getPublication') return null as T;
    if (request.op === 'publishOnce') throw Object.assign(new Error('process exited'), { code: 'outcomeUnknown' });
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport);
  const publication = { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId };
  await assert.rejects(store.publish({ name: 'App', html: '<p>one</p>', publication }), /process exited/);
  await assert.rejects(store.publish({ name: 'App', html: '<p>different</p>', publication }), /conflicts/);
  const [sent] = calls.filter(request => request.op === 'publishOnce');
  assert.equal(sent.requestId, requestId);
  assert.equal(sent.sourceDirectory, publication.sourceDirectory);
  assert.equal(calls.filter(request => request.op === 'publishOnce').length, 1);
});

test('an uncommitted publication with lost or changed staging stays pending for review', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID(), calls: Record<string, any>[] = [];
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    calls.push(request);
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'getPublication') return null as T;
    if (request.op === 'publishOnce') {
      if (calls.filter(row => row.op === 'publishOnce').length === 1) throw Object.assign(new Error('process exited'), { code: 'outcomeUnknown' });
      const file = await fs.readFile(join(request.request.sourcePath, 'index.html'), 'utf8');
      if (file !== '<p>original</p>') throw new Error('staged content does not match digest');
    }
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const config = join(root, 'config', 'local-apps', 'v2');
  const original = new CoreLocalAppStore(config, transport);
  await assert.rejects(original.publish({ name: 'App', html: '<p>original</p>',
    publication: { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId } }), /process exited/);
  const staged = calls.find(request => request.op === 'publishOnce')!.request.sourcePath;
  await fs.writeFile(join(staged, 'index.html'), '<p>changed</p>');
  const reopened = new CoreLocalAppStore(config, transport);
  await assert.rejects(reopened.resumePublication(requestId), /does not match digest/);
  assert.equal((await reopened.pendingPublications())[0]?.requestId, requestId);
  await fs.rm(staged, { recursive: true });
  await assert.rejects(reopened.resumePublication(requestId), /ENOENT/);
  assert.equal((await reopened.pendingPublications())[0]?.requestId, requestId);
  const attempts = calls.filter(request => request.op === 'publishOnce');
  assert.ok(attempts.every(request => request.requestId === requestId && request.stagedDigest === 'd'.repeat(64)));
});

test('a disappeared SDK receipt cannot turn a historical recovery into a new publish', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-replay-only-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID();
  const calls: Record<string, any>[] = [];
  let attempt = 0;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    calls.push(request);
    if (request.op === 'fingerprintAuthoringPublication') return { stagedDigest: 'd'.repeat(64) } as T;
    if (request.op === 'getPublication') return { record: { appId: id } } as T;
    if (request.op === 'publishOnce') {
      if (attempt++ === 0) throw Object.assign(new Error('process exited'), { code: 'outcomeUnknown' });
      assert.equal(request.replayOnly, true);
      throw new Error('committed receipt no longer exists');
    }
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(join(root, 'config', 'local-apps', 'v2'), transport);
  await assert.rejects(store.publish({ name: 'App', html: '<p>original</p>',
    publication: { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId } }), /process exited/);
  await assert.rejects(store.resumePublication(requestId), /receipt no longer exists/);
  assert.equal((await store.pendingPublications())[0]?.requestId, requestId);
  assert.equal(calls.filter(request => request.op === 'publishOnce').length, 2);
});

for (const moved of [false, true]) {
  test(`a preparing publication resumes the original bytes ${moved ? 'after' : 'before'} the host staging rename`, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-preparing-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const requestId = randomUUID(), sessionId = randomUUID(), config = join(root, 'config', 'local-apps', 'v2');
    let sent = 0;
    const result = { record: { appId: id, currentRevision: 1, latestRevision: 1, name: 'App', summary: '', executionGrants: [], createdAtMs: 1, updatedAtMs: 2 },
      release: { appId: id, revision: 1, digest: 'd'.repeat(64), manifest } };
    const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
      if (request.op === 'getPublication') return null as T;
      if (request.op === 'fingerprintAuthoringPublication') {
        assert.equal(await fs.readFile(join(request.sourcePath, 'index.html'), 'utf8'), '<p>captured</p>');
        return { stagedDigest: 'd'.repeat(64) } as T;
      }
      if (request.op === 'publishOnce') {
        sent++;
        assert.equal(request.requestId, requestId);
        assert.equal(request.stagedDigest, 'd'.repeat(64));
        assert.equal(await fs.readFile(join(request.request.sourcePath, 'index.html'), 'utf8'), '<p>captured</p>');
        return result as T;
      }
      if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
      throw new Error(`Unexpected request ${request.op}`);
    } };
    const store = new CoreLocalAppStore(config, transport);
    await fs.mkdir(store.importsRoot, { recursive: true });
    const imports = await fs.realpath(store.importsRoot), incoming = join(imports, 'original-tool-stage');
    const sourcePath = join(imports, `host-publish-${requestId}`);
    await fs.mkdir(incoming); await fs.writeFile(join(incoming, 'index.html'), '<p>captured</p>');
    const intents = new PublicationIntents(config, imports);
    await intents.capture({ requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId,
      expectedRevision: 0, stagedDigest: 'd'.repeat(64), sourcePath, stagingInputPath: incoming });
    if (moved) await fs.rename(incoming, sourcePath);
    const reopened = new CoreLocalAppStore(config, transport);
    assert.equal((await reopened.pendingPublications())[0]?.requestId, requestId);
    await reopened.resumePublication(requestId);
    assert.equal(sent, 1);
    assert.deepEqual(await reopened.pendingPublications(), []);
  });
}

test('a preparing publication with missing original input remains visible and is not resampled', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-prepare-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const requestId = randomUUID(), sessionId = randomUUID(), config = join(root, 'config', 'local-apps', 'v2');
  let publishes = 0;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
    if (request.op === 'getPublication') return null as T;
    if (request.op === 'fingerprintAuthoringPublication') { await fs.stat(request.sourcePath); return { stagedDigest: 'd'.repeat(64) } as T; }
    if (request.op === 'publishOnce') publishes++;
    throw new Error(`Unexpected request ${request.op}`);
  } };
  const store = new CoreLocalAppStore(config, transport);
  await fs.mkdir(store.importsRoot, { recursive: true });
  const imports = await fs.realpath(store.importsRoot), incoming = join(imports, 'missing-tool-stage');
  const intents = new PublicationIntents(config, imports);
  await intents.capture({ requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId,
    expectedRevision: 0, stagedDigest: 'd'.repeat(64), sourcePath: join(imports, `host-publish-${requestId}`), stagingInputPath: incoming });
  await assert.rejects(store.resumePublication(requestId), /ENOENT/);
  assert.equal((await store.pendingPublications())[0]?.requestId, requestId);
  assert.equal(publishes, 0);
});

// Windows cannot fsync a directory. Losing the acknowledgement after the
// real rename exercises recovery from a committed preparing intent everywhere.
const intentFaults = ['rename acknowledgement'];
if (process.platform !== 'win32') intentFaults.push('directory fsync');
for (const fault of intentFaults) for (const takeoverFails of [false, true]) {
  test(`preparing intent ${fault} failure preserves or safely repairs staging when takeover ${takeoverFails ? 'also fails' : 'succeeds'}`, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'local-app-publish-fsync-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const requestId = randomUUID(), sessionId = randomUUID(), config = join(root, 'config', 'local-apps', 'v2');
    const result = { record: { appId: id, currentRevision: 1, latestRevision: 1, name: 'App', summary: '', executionGrants: [], createdAtMs: 1, updatedAtMs: 2 },
      release: { appId: id, revision: 1, digest: 'd'.repeat(64), manifest } };
    let sent = 0;
    const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, any>) => {
      if (request.op === 'fingerprintAuthoringPublication') {
        const bytes = await fs.readFile(join(request.sourcePath, 'index.html'));
        return { stagedDigest: createHash('sha256').update(bytes).digest('hex') } as T;
      }
      if (request.op === 'getPublication') return null as T;
      if (request.op === 'publishOnce') { sent++; assert.equal(request.requestId, requestId); return result as T; }
      if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
      throw new Error(`Unexpected request ${request.op}`);
    } };
    const store = new CoreLocalAppStore(config, transport);
    await fs.mkdir(store.importsRoot, { recursive: true });
    const imports = await fs.realpath(store.importsRoot), inputPath = join(imports, 'sdk-original');
    const fixedPath = join(imports, `host-publish-${requestId}`), intentDirectory = join(config, 'publication-intents');
    await fs.mkdir(inputPath); await fs.writeFile(join(inputPath, 'index.html'), '<p>captured</p>');
    const publication = { requestId, sourceDirectory: '/ordinary/project', authoringSessionId: sessionId };
    const originalOpen = fs.open, originalRename = fs.rename;
    const injected = Object.assign(new Error(`simulated intent ${fault} failure`), { code: 'EIO' });
    if (fault === 'directory fsync') (fs as any).open = async (...args: any[]) => {
      if (args[0] === intentDirectory && args[1] === 'r') throw injected;
      return (originalOpen as any)(...args);
    };
    (fs as any).rename = async (...args: any[]) => {
      if (takeoverFails && args[0] === inputPath && args[1] === fixedPath) throw Object.assign(new Error('simulated takeover failure'), { code: 'EIO' });
      await (originalRename as any)(...args);
      if (fault === 'rename acknowledgement' && args[1] === join(intentDirectory, `${requestId}.json`)) throw injected;
    };
    try { await assert.rejects(store.publish({ name: 'App', staged_path: inputPath, publication }), error => error === injected); }
    finally { (fs as any).open = originalOpen; (fs as any).rename = originalRename; }
    assert.equal(sent, 0, 'the SDK mutation was not admitted');
    assert.equal((await store.pendingPublications())[0]?.requestId, requestId);
    if (takeoverFails) {
      await fs.rm(inputPath, { recursive: true });
      const retained = join(imports, 'sdk-retained-identical');
      await fs.mkdir(retained); await fs.writeFile(join(retained, 'index.html'), '<p>changed</p>');
      await assert.rejects(store.publish({ name: 'App', staged_path: retained, publication }), /conflicts/);
      assert.equal(sent, 0);
      await fs.writeFile(join(retained, 'index.html'), '<p>captured</p>');
      await store.publish({ name: 'App', staged_path: retained, publication });
    } else {
      assert.equal(await fs.readFile(join(fixedPath, 'index.html'), 'utf8'), '<p>captured</p>');
      await fs.rm(inputPath, { recursive: true, force: true });
      await store.resumePublication(requestId);
    }
    assert.equal(sent, 1);
    assert.deepEqual(await store.pendingPublications(), []);
  });
}

test('standalone library client rejects pending work on EOF and requires explicit host recovery', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-client-test-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'server.mjs'), executable = join(root, 'bridge');
  await fs.writeFile(source, `import {createInterface} from 'node:readline';\ncreateInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line); if(r.request.op==='exit')process.exit(0);else if(r.request.op==='fail')process.stderr.write('fixture failure\\n',()=>process.exit(17));else if(r.request.op==='signal')process.kill(process.pid,'SIGTERM');else if(r.request.op!=='hang')process.stdout.write(JSON.stringify({id:r.id,ok:true,value:{op:r.request.op}})+'\\n');});`);
  await fs.writeFile(executable, `#!/bin/sh\nexec '${process.execPath}' '${source}' "$@"\n`, { mode: 0o700 });
  const reports: string[] = [];
  const client = new LocalAppCoreClient(executable, root, message => reports.push(message)); t.after(() => client.dispose());
  assert.deepEqual(await client.request({ op: 'list' }), { op: 'list' });
  await assert.rejects(client.request({ op: 'exit' }), /exited/);
  assert.match(reports.join(''), /code=0, signal=null/);
  assert.throws(() => client.request({ op: 'list' }), /restart/);
  const failureReports: string[] = [];
  const failed = new LocalAppCoreClient(executable, root, message => failureReports.push(message)); t.after(() => failed.dispose());
  assert.deepEqual(await failed.request({ op: 'list' }), { op: 'list' });
  await assert.rejects(failed.request({ op: 'fail' }), (error: Error) => {
    assert.match(error.message, /exited/);
    assert.doesNotMatch(error.message, /fixture failure/);
    return true;
  });
  assert.match(failureReports.join(''), /fixture failure/);
  assert.match(failureReports.join(''), /code=17, signal=null/);
  const thrownReports: string[] = [];
  const throwing = new LocalAppCoreClient(executable, root, message => { thrownReports.push(message); throw new Error('report failed'); });
  t.after(() => throwing.dispose());
  let notified = false;
  throwing.onDisconnected(() => { notified = true; });
  assert.deepEqual(await throwing.request({ op: 'list' }), { op: 'list' });
  const unknown = assert.rejects(throwing.request({ op: 'hang' }, { waitForCompletion: true }), /outcome is unknown.*exited/);
  const rejected = assert.rejects(throwing.request({ op: 'fail' }), /exited/);
  await Promise.all([unknown, rejected]);
  assert.equal(notified, true);
  assert.match(thrownReports.join(''), /fixture failure/);
  assert.match(thrownReports.join(''), /code=17, signal=null/);
  const signalReports: string[] = [];
  const signaled = new LocalAppCoreClient(executable, root, message => signalReports.push(message)); t.after(() => signaled.dispose());
  assert.deepEqual(await signaled.request({ op: 'list' }), { op: 'list' });
  await assert.rejects(signaled.request({ op: 'signal' }), /exited/);
  assert.match(signalReports.join(''), /code=null, signal=SIGTERM/);
  const spawnReports: string[] = [];
  const missing = new LocalAppCoreClient(join(root, 'missing-bridge'), root, message => spawnReports.push(message));
  const disconnected = new Promise<Error>(resolve => missing.onDisconnected(resolve));
  await assert.rejects(missing.request({ op: 'list' }));
  await disconnected;
  assert.match(spawnReports.join(''), /closed \(code=.*signal=null\): .*ENOENT/);
  await missing.dispose();
  const recovered = new LocalAppCoreClient(executable, root); t.after(() => recovered.dispose());
  assert.deepEqual(await recovered.request({ op: 'list' }), { op: 'list' });
  await client.dispose(); assert.throws(() => client.request({ op: 'list' }), /closed/);
});

test('an admitted native mutation waits past the read timeout for its response or actual process exit', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-drain-test-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'server.mjs'), executable = join(root, 'bridge');
  await fs.writeFile(source, `import {createInterface} from 'node:readline';\ncreateInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.request.op==='exit')process.exit(0);else if(r.request.op!=='hang')setTimeout(()=>process.stdout.write(JSON.stringify({id:r.id,ok:true,value:{op:r.request.op}})+'\\n'),80);});`);
  await fs.writeFile(executable, `#!/bin/sh\nexec '${process.execPath}' '${source}' "$@"\n`, { mode: 0o700 });
  const client = new LocalAppCoreClient(executable, root, () => undefined, 20); t.after(() => client.dispose());
  await assert.rejects(client.request({ op: 'slow-read' }), /timed out/);
  assert.deepEqual(await client.request({ op: 'publishAuthoring' }, { waitForCompletion: true }), { op: 'publishAuthoring' });
  let settled = false;
  const pending = client.request({ op: 'hang' }, { waitForCompletion: true }).then(
    () => { settled = true; return null; }, error => { settled = true; return error; },
  );
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(settled, false, 'the host must retain the mutation after the ordinary request deadline');
  const exit = client.request({ op: 'exit' }, { waitForCompletion: true }).catch(error => error);
  assert.match(String(await pending), /exited/);
  assert.match(String(await exit), /exited/);
});

test('device consent belongs to the exact release and historical consent does not authorize new code', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-consent-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const executionGrants = ['digest-1'];
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, unknown>) => {
    if (request.op === 'get') return { appId: id, currentRevision: 1, latestRevision: 2, name: 'App', summary: '', executionGrants, createdAtMs: 1, updatedAtMs: 2 } as T;
    if (request.op === 'getRelease') return { appId: id, revision: request.revision, digest: `digest-${request.revision}`, manifest: { ...manifest, capabilities: ['process', 'clipboard'] } } as T;
    if (request.op === 'layout') return { sourcePath: `/release/${request.revision}`, dataPath: '/data' } as T;
    if (request.op === 'revoke') { executionGrants.length = 0; return {} as T; }
    throw new Error('Unexpected request ' + request.op);
  } };
  const store = new CoreLocalAppStore(root, transport);
  const previous = await store.getRevision(id, 1);
  previous.grants = ['process', 'clipboard']; await store.save(previous);
  assert.deepEqual((await store.getRevision(id, 1)).grants, ['clipboard', 'process']);
  assert.deepEqual((await store.get(id)).grants, []);
  // Removing Linux/process permission must work even while retaining clipboard.
  previous.grants = ['clipboard']; await store.save(previous);
  assert.deepEqual(executionGrants, []);
  assert.deepEqual((await store.getRevision(id, 1)).grants, ['clipboard']);
  await store.revoke(id);
  assert.deepEqual((await store.getRevision(id, 1)).grants, []);
});

test('Agent preferences survive updates but grants remain bound to exact release digests', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-core-agent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let latest = 1;
  const transport: LocalAppCoreTransport = { dispose: async () => undefined, request: async <T>(request: Record<string, unknown>) => {
    if (request.op === 'get') return { appId: id, currentRevision: 1, latestRevision: latest, name: 'App', summary: '', executionGrants: [], createdAtMs: 1, updatedAtMs: 2 } as T;
    if (request.op === 'getRelease') return { appId: id, revision: request.revision, digest: `digest-${request.revision}`, manifest: { ...manifest, capabilities: ['agent'], agent: {tools: []} } } as T;
    if (request.op === 'layout') return { sourcePath: '/release/source', dataPath: '/data' } as T;
    if (request.op === 'revoke') return {} as T;
    throw new Error('Unexpected request ' + request.op);
  } };
  const store = new CoreLocalAppStore(root, transport);
  const first = await store.get(id);
  first.agent = { enabled: true, model: {providerId:'configured',modelId:'vision'}, tools:[], background:false,maxTurns:20,timeoutMs:600000 };
  first.grants = ['agent']; await store.save(first);
  latest = 2;
  const second = await store.get(id);
  assert.deepEqual(second.agent, first.agent, 'native model choices are retained');
  assert.deepEqual(second.grants, [], 'a new code digest receives no existing capability grants');
  assert.deepEqual((await store.getRevision(id, 1)).grants, ['agent']);
  await store.revoke(id);
  const revoked = await store.getRevision(id, 1);
  assert.deepEqual(revoked.grants, []);
  assert.equal(revoked.agent?.enabled, false);
  assert.deepEqual(revoked.agent?.tools, []);
});

test('slow native stdin stops new pipe writes until drain and preserves the phase boundary', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-pipe-order-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, 'server.mjs'), executable = join(root, 'bridge');
  await fs.writeFile(source, `import {createInterface} from 'node:readline';
    const order = [];
    setTimeout(() => createInterface({input:process.stdin}).on('line', line => {
      const { id, request } = JSON.parse(line);
      order.push(request.op);
      process.stdout.write(JSON.stringify({id,ok:true,value:order})+'\\n');
    }), 100);`);
  await fs.writeFile(executable, `#!/bin/sh\nexec '${process.execPath}' '${source}' "$@"\n`, { mode: 0o700 });
  const client = new LocalAppCoreClient(executable, root);
  t.after(() => client.dispose());
  const log = client.request({ op: 'appendLog', text: 'x'.repeat(1024 * 1024) });
  const update = client.request({ op: 'updateRun' });
  const internal = client as unknown as { draining: boolean; outgoing: Map<string, string> };
  assert.equal(internal.draining, true);
  assert.equal(internal.outgoing.size, 1);
  assert.deepEqual(await log, ['appendLog']);
  assert.deepEqual(await update, ['appendLog', 'updateRun']);
  assert.equal(internal.outgoing.size, 0);
});

test('remote revision checks skip layout and load a manifest only to resolve migration', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'remote-revision-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let latest = 1, schema = 1, deleted = false;
  const operations: unknown[] = [];
  const store = new CoreLocalAppStore(root, { dispose: async () => {}, async request<T>(input: Record<string, unknown>) {
    operations.push(input.op);
    if (deleted) throw new Error('deleted');
    if (input.op === 'get') return { appId: id, currentRevision: 1, latestRevision: latest, dataSchemaVersion: 1 } as T;
    assert.equal(input.op, 'getRelease');
    assert.equal(input.revision, latest);
    return { appId: id, revision: latest, manifest: { ...manifest, dataSchema: { version: schema } } } as T;
  } });
  assert.equal(await store.runnableRevision(id), 1);
  assert.deepEqual(operations, ['get']);
  latest = 2;
  assert.equal(await store.runnableRevision(id), 2);
  schema = 2;
  assert.equal(await store.runnableRevision(id), 1);
  assert.deepEqual(operations, ['get', 'get', 'getRelease', 'get', 'getRelease']);
  deleted = true;
  await assert.rejects(store.runnableRevision(id), /deleted/);
  deleted = false;
  await fs.mkdir(store.directory(id), { recursive: true });
  await fs.writeFile(join(store.directory(id), 'preferences.json'), '{broken');
  await assert.rejects(store.runnableRevision(id), SyntaxError);
});
