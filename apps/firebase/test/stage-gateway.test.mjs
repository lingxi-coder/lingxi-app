import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStageSessionVerifier, stageConfiguration, stageHostingConfig } from '../src/collaboration-stage.mjs';
import { createInboxHandler } from '../src/inbox-http.mjs';
import { inboxStageProject } from '../src/inbox-stage-config.mjs';

const site = 'lx-release-qa-abc1234', gateway = site + '-gateway';
const env = { K_SERVICE: gateway, LINGXI_DATA_PROJECT: inboxStageProject, DATASET_ORIGIN_A: 'https://core.run.app',
  LINGXI_RELEASE_QA_WEB_ORIGIN: 'https://' + site + '.web.app' };

test('a Stage service only accepts its matching site, project and Core topology', () => {
  const stage = stageConfiguration(env);
  assert.deepEqual(stage.services, [env.DATASET_ORIGIN_A]);
  assert.ok(stage.origins.includes(env.LINGXI_RELEASE_QA_WEB_ORIGIN));
  for (const patch of [{ LINGXI_DATA_PROJECT: 'lingxi-5e4b2' }, { K_SERVICE: 'teamsapi' }, { DATASET_ORIGIN_A: '' },
    { DATASET_ORIGIN_B: 'https://extra.run.app' }, { FIRESTORE_EMULATOR_HOST: 'localhost' }, { LINGXI_RELEASE_QA_WEB_ORIGIN: 'https://other.web.app' }])
    assert.throws(() => stageConfiguration({ ...env, ...patch }));
});

test('both Hosting sites keep their content and send all collaboration paths to one service before the SPA', () => {
  const spa = { glob: '**', path: '/index.html' };
  const push = { glob: '/v1/push', run: { serviceId: 'pushapi' } };
  const config = { headers: [{ glob: '/asset' }], rewrites: [{ glob: '/v1/teams/**', run: { serviceId: 'teamsapi' } }, push, spa] };
  const a = stageHostingConfig(config, site, gateway), b = stageHostingConfig(config, inboxStageProject, gateway);
  assert.deepEqual(a, b);
  assert.deepEqual(a, stageHostingConfig(a, site, gateway));
  assert.deepEqual(a.headers, config.headers);
  assert.deepEqual(a.rewrites.slice(-2), [push, spa]);
  for (const name of ['teams', 'inbox', 'services', 'friends', 'dataset-browser'])
    assert.equal(a.rewrites.find(rule => rule.glob === '/v1/' + name + '{,/**}').run.serviceId, gateway);
  assert.throws(() => stageHostingConfig(config, 'lingxi-5e4b2', gateway));
});

test('Stage inbox verifies the session and bootstraps the first page only', async () => {
  const calls = [];
  const handle = createInboxHandler({ origins: stageConfiguration(env).origins, verifyToken: async token => {
    if (token !== 'valid') throw Error();
    return { uid: 'qa' };
  }, jobs: { bootstrap: async uid => calls.push(uid) }, inbox: { execute: async () => ({ items: [], next: null }) } });
  const page = (token, after) => handle(new Request('https://stage.test/v1/inbox', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, Origin: env.LINGXI_RELEASE_QA_WEB_ORIGIN },
    body: JSON.stringify({ action: 'list', after })
  }));
  assert.equal((await page('wrong')).status, 401);
  assert.deepEqual(await (await page('valid')).json(), { items: [], next: null });
  await page('valid', 'cursor');
  assert.deepEqual(calls, ['qa']);
});

test('Stage session checks fail closed without mistaking a temporary outage for a revoked user', async () => {
  let queries = 0;
  const auth = { verifyIdToken: async () => ({ uid: 'member', auth_time: 100 }) };
  async function status(request, verifier = auth) {
    const handler = createInboxHandler({ verifyToken: createStageSessionVerifier(verifier, 'https://lookup.test', request),
      jobs: { bootstrap: async () => {} }, inbox: { execute: async () => { queries++; return { items: [] }; } } });
    return (await handler(new Request('https://stage.test/v1/inbox', { method: 'POST', headers: { authorization: 'Bearer fixture' },
      body: JSON.stringify({ action: 'list' }) }))).status;
  }
  const lookup = user => async () => Response.json({ users: [user] });
  const valid = { localId: 'member', validSince: '100' };
  for (const code of [429, 500, 503]) assert.equal(await status(async () => Response.json({}, { status: code })), 503);
  assert.equal(await status(async () => { throw new Error('connection lost'); }), 503);
  assert.equal(await status(lookup(valid), { verifyIdToken: async () => { throw { code: 'auth/id-token-expired' }; } }), 401);
  assert.equal(await status(async () => Response.json({ error: { message: 'INVALID_ID_TOKEN' } }, { status: 400 })), 401);
  for (const user of [{ ...valid, localId: 'other' }, { ...valid, disabled: true }, { ...valid, validSince: 101 }]) {
    assert.equal(await status(lookup(user)), 401);
  }
  assert.equal(queries, 0);
  assert.equal(await status(lookup(valid)), 200);
  assert.equal(queries, 1);
});
