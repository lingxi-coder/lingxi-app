import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { lazyRuntime } from '../src/runtime-loader.mjs';
import { createTeamsHttp } from '../src/teams-http-runtime.mjs';

test('one service initialization per instance, including a shared failure followed by a retry', async () => {
  let starts = 0;
  const load = lazyRuntime(async () => {
    if (++starts === 1) throw new Error('temporary');
    return {};
  });
  const first = load();
  assert.equal(load(), first);
  await assert.rejects(first, /temporary/);
  const next = load();
  assert.equal(load(), next);
  assert.equal(await load(), await next);
  assert.equal(starts, 2);
});

test('function discovery, telemetry and model preflight stay independent of Teams and Inbox', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { Writable } from 'node:stream';
    const names = new Set();
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (result.url.includes('/src/')) names.add(result.url.split('/').at(-1));
      return result;
    } });
    const functions = await import('./src/index.mjs');
    const call = async (api, url) => {
      const res = Object.assign(new Writable({ write(_data, _encoding, done) { done(); } }), {
        set() { return this; }, status(code) { this.code = code; return this; },
        sendStatus(code) { this.status(code).end(); }, send(data) { this.end(data); }
      });
      await api({ method: 'OPTIONS', url, headers: { origin: 'https://demo-rt.web.app' } }, res);
      return res.code;
    };
    assert.equal(await call(functions.telemetryApi, '/'), 405);
    assert.equal(await call(functions.llmApi, '/v1/llm'), 204);
    for (const name of ['teams.mjs', 'shared-bot-commands.mjs', 'inbox-store.mjs', 'inbox-runtime.mjs'])
      assert.equal(names.has(name), false, name);
    assert.equal(await call(functions.teamsApi, '/v1/teams'), 204);
    assert.equal(await call(functions.teamsApi, '/v1/friends/profile'), 204);
    assert.equal(await call(functions.teamsPresenceApi, '/v1/teams/presence'), 204);
    assert.equal(names.has('teams.mjs'), true);
    assert.equal(names.has('team-dataset-runtime.mjs'), false);
    assert.equal(await call(functions.inboxApi, '/v1/inbox'), 204);
    assert.equal(names.has('inbox-runtime.mjs'), true);
    const empty = { data: () => undefined, exists: false };
    const change = { data: { before: empty, after: empty }, params: {} };
    await Promise.all([
      functions.onInboxTeamTask.run(change),
      functions.onInboxServiceTask.run(change),
      functions.onTeamMembershipCleanup.run(change),
      functions.onHostedBotAudienceCleanup.run(change),
      functions.onBotHostGroupReady.run(change),
      functions.onInboxTeamConversation.run(change)
    ]);
    assert.equal(names.has('team-dataset-runtime.mjs'), false);
    assert.equal(await call(functions.teamsApi, '/v1/teams/datasets'), 204);
    assert.equal(names.has('team-dataset-runtime.mjs'), true);
  `], { cwd: new URL('../', import.meta.url), env: {
    ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: 'demo-rt' }), GCLOUD_PROJECT: 'demo-rt',
    LINGXI_DATASET_WEB_AGENT: '', LINGXI_DATASET_ORIGIN: '', LINGXI_DATASET_PAGES_BUCKET: ''
  } });
});

function response() {
  return Object.assign(new EventEmitter(), {
    status(code) { this.code = code; return this; },
    set() {}, json(body) { this.body = body; }, send(body) { this.body = body; }
  });
}

test('plain Teams requests survive dataset initialization failure and never route through the browser bridge', async () => {
  let starts = 0;
  const calls = [];
  const serve = createTeamsHttp({
    db: {}, loadFriends: async () => ({}),
    async loadTeamDataset() {
      if (++starts === 1) throw Error('unavailable');
      return {
        teams: {},
        browser(request) {
          const path = new URL(request.url).pathname;
          calls.push(path);
          if (path.startsWith('/v1/dataset-browser')) return new Response('bridge');
        }
      };
    }
  });
  const run = async (url, method = 'OPTIONS', rawBody) => {
    const res = response();
    await serve({ method, url, headers: {}, rawBody }, res);
    return res.code;
  };
  assert.equal(await run('/v1/teams/datasets', 'POST', Buffer.alloc(131073)), 413);
  assert.equal(await run('/v1/services'), 204);
  assert.equal(starts, 0);
  await assert.rejects(run('/v1/dataset-browser'), /unavailable/);
  assert.equal(await run('/v1/teams/messages'), 204);
  assert.deepEqual(await Promise.all([run('/v1/dataset-browser'), run('/v1/dataset-browser/launch')]), [200, 200]);
  for (const path of ['/v1/teams/datasets', '/v1/teams/dataset-pages', '/v1/teams/dataset-captures',
    '/v1/teams/visualizations', '/v1/teams/visualization-watch', '/v2/dataset-runs']) {
    assert.equal(await run(path), 204);
    assert.equal(calls.at(-1), path);
  }
  assert.equal(await run('/v1/friends'), 204);
  assert.equal(starts, 2);
  assert.equal(calls.length, 8);
});

test('disconnect during dataset initialization keeps a cancelled watch out of the handler', async () => {
  let release, dispatched = 0;
  const ready = new Promise(resolve => { release = resolve; });
  const serve = createTeamsHttp({
    db: {}, loadFriends: async () => ({}),
    async loadTeamDataset() {
      await ready;
      return { teams: {}, browser() { dispatched++; } };
    }
  });
  const res = response();
  const pending = serve({ method: 'POST', url: '/v1/teams/visualization-watch', headers: {} }, res);
  res.emit('close');
  release();
  await pending;
  assert.equal(dispatched, 0);
  assert.equal(res.code, undefined);
});
