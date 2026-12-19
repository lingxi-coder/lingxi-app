import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const entry = new URL('../src/index.mjs', import.meta.url);
const project = 'lingxi-dataset-v2-stg-fixture';

test('Dataset staging uses only its project’s identities and browser origins', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Writable } from 'node:stream';
    const project = process.env.GCLOUD_PROJECT;
    const { teamsApi, llmApi, onDatasetTaskDelivery } = await import(${JSON.stringify(entry.href)});
    assert.equal(teamsApi.__endpoint.serviceAccountEmail, 'push-api@' + project + '.iam.gserviceaccount.com');
    assert.equal(onDatasetTaskDelivery.__endpoint.serviceAccountEmail, teamsApi.__endpoint.serviceAccountEmail);
    assert.equal(llmApi.__endpoint.serviceAccountEmail, 'llm-proxy@' + project + '.iam.gserviceaccount.com');
    assert.deepEqual(teamsApi.__endpoint.secretEnvironmentVariables, [{ key: 'LINGXI_DATASET_RENDER_KEY' }]);
    for (const [route, path] of [[teamsApi, '/v1/teams'], [llmApi, '/v1/llm']]) {
      async function preflight(origin) {
        const res = Object.assign(new Writable({ write(_chunk, _encoding, done) { done(); } }), {
          headers: new Map(),
          set(name, value) { this.headers.set(name, value); return this; },
          status(value) { this.code = value; return this; },
          send(body) { this.end(body); },
        });
        await route({ method: 'OPTIONS', url: path, headers: { origin } }, res);
        return res;
      }
      const staging = 'https://' + project + '.web.app';
      const accepted = await preflight(staging);
      assert.equal(accepted.code, 204);
      assert.equal(accepted.headers.get('access-control-allow-origin'), staging);
      const rejected = await preflight('https://lingxios.net');
      assert.equal(rejected.code, 403);
      assert.equal(rejected.headers.has('access-control-allow-origin'), false);
    }
  `], { env: { ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: project }), GCLOUD_PROJECT: project } });
});

test('production declares no render secret: firebase-tools would refuse to deploy without one', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { declaredParams } from 'firebase-functions/params';
    const { teamsApi } = await import(${JSON.stringify(entry.href)});
    assert.equal(teamsApi.__endpoint.secretEnvironmentVariables, undefined);
    assert.deepEqual(declaredParams.filter(param => param.name === 'LINGXI_DATASET_RENDER_KEY'), []);
  `], { env: { ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: 'lingxi-5e4b2' }), GCLOUD_PROJECT: 'lingxi-5e4b2' } });
});

test('Team ingress checks the attachment request budget before constructing the request', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    const { teamsApi } = await import(${JSON.stringify(entry.href)});
    const { attachmentWriteRequestBytes } = await import(${JSON.stringify(new URL('../src/team-attachment-limits.mjs', import.meta.url).href)});
    const res = Object.assign(new EventEmitter(), {
      status(value) { this.code = value; return this; },
      json(value) { this.body = value; },
    });
    await teamsApi({ method: 'POST', url: '/v1/teams/messages', headers: {},
      rawBody: Buffer.alloc(attachmentWriteRequestBytes + 1) }, res);
    assert.equal(res.code, 413);
    assert.deepEqual(res.body, { error: { code: 'REQUEST_TOO_LARGE' } });
  `], { env: { ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: 'lingxi-5e4b2' }), GCLOUD_PROJECT: 'lingxi-5e4b2' } });
});

test('waiting visualization checks have their own many-request function and Hosting route', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { readFileSync } from 'node:fs';
    const { teamsApi, teamsWatchApi } = await import(${JSON.stringify(entry.href)});
    assert.equal(teamsWatchApi.__endpoint.concurrency, 500);
    assert.equal(teamsWatchApi.__endpoint.availableMemoryMb, 512);
    assert.equal(teamsWatchApi.__endpoint.cpu, 1);
    assert.equal(teamsWatchApi.__endpoint.serviceAccountEmail, teamsApi.__endpoint.serviceAccountEmail);
    const res = Object.assign(new EventEmitter(), {
      status(value) { this.code = value; return this; },
      json(value) { this.body = value; },
    });
    await teamsWatchApi({ method: 'POST', url: '/v1/teams/messages', headers: {}, rawBody: Buffer.from('{}') }, res);
    assert.equal(res.code, 404);
    const config = JSON.parse(readFileSync(new URL('../../../firebase.json', ${JSON.stringify(entry.href)}), 'utf8'));
    const sources = config.hosting.rewrites.map(rewrite => rewrite.source);
    const watch = sources.indexOf('/v1/teams/visualization-watch');
    assert.ok(watch >= 0 && watch < sources.indexOf('/v1/teams/**'));
    assert.equal(config.hosting.rewrites[watch].function.functionId, 'teamsWatchApi');
  `], { env: { ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: 'lingxi-5e4b2' }), GCLOUD_PROJECT: 'lingxi-5e4b2' } });
});

test('the general Teams function refuses heartbeats before loading datasets', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    const { teamsApi, teamsPresenceApi } = await import(${JSON.stringify(entry.href)});
    for (const [api, url, expected] of [[teamsApi, '/v1/teams/presence', 404], [teamsPresenceApi, '/v1/teams', 404],
      [teamsPresenceApi, '/v1/teams/presence', 401]]) {
      const res = Object.assign(new EventEmitter(), { status(value) { this.code = value; return this; }, json() {}, set() {}, send() {} });
      await api({ method: 'POST', url, headers: {}, rawBody: Buffer.from('{}') }, res);
      assert.equal(res.code, expected);
    }
  `], { env: { ...process.env, FIREBASE_CONFIG: JSON.stringify({ projectId: 'demo-team-presence' }), GCLOUD_PROJECT: 'demo-team-presence' } });
});
