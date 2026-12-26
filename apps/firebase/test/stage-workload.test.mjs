import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyStageWorkload } from '../src/stage-workload.mjs';
import { stageRenderer } from '../src/stage-render-transport.mjs';

test('Stage maintenance accepts only the configured verified identity and audience', async () => {
  const audience = 'https://example.invalid/internal/prune-team-visualizations';
  const email = 'worker@stage.iam.gserviceaccount.com';
  const verify = verifyStageWorkload(audience, email, {
    async verifyIdToken(input) {
      assert.equal(input.audience, audience);
      if (input.idToken === 'invalid') throw Error('rejected');
      return { getPayload: () => ({ email: input.idToken === 'other' ? 'different' : email,
        email_verified: input.idToken !== 'unverified' }) };
    },
  });
  assert.equal(await verify('Bearer fixture'), true);
  for (const header of ['', 'Basic fixture', 'Bearer invalid', 'Bearer other', 'Bearer unverified'])
    assert.equal(await verify(header), false);
});

test('Stage rendering binds the identity client and transport to the configured origin', async () => {
  const origin = 'https://example.invalid:18444';
  let calls = 0;
  const transport = stageRenderer(origin, 'fixture', {
    async getIdTokenClient(target) {
      assert.equal(target, origin);
      calls++;
      return { getRequestHeaders: () => new Headers({ authorization: 'Bearer fixture' }) };
    },
  });
  assert.equal(await transport.authorization(), 'Bearer fixture');
  await transport.authorization();
  assert.equal(calls, 1);
  assert.throws(() => transport.fetchRequest(new URL('https://other.invalid/open'), {}));
  assert.throws(() => stageRenderer('http://example.invalid', 'fixture'));
  assert.throws(() => stageRenderer(origin, ''));
});

test('the isolated stage renderer ships only the workload verifier dependency', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = file => readFile(new URL('../deploy/stage-renderer/' + file, import.meta.url), 'utf8');
  const manifest = JSON.parse(await source('package.json'));
  const lock = JSON.parse(await source('package-lock.json'));
  assert.deepEqual(Object.keys(manifest.dependencies), ['google-auth-library']);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(lock.packages['node_modules/google-auth-library'].version, manifest.dependencies['google-auth-library']);
  const script = await source('render-source.py');
  for (const file of ['package.json', 'package-lock.json']) {
    assert.ok(script.includes('"firebase/deploy/stage-renderer/' + file + '": "' + file + '"'));
  }
  assert.ok(!script.includes('deploy/dataset-gateway/'));
});
