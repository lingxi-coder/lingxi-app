import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifyCutoverTarget } from '../scripts/team-settings-cutover.mjs';

test('channel invitation routes have private Hosting headers and static assets stay cacheable', async () => {
  const config = JSON.parse(await readFile(new URL('../../../firebase.json', import.meta.url), 'utf8'));
  const headers = url => {
    const { pathname } = new URL(url, 'https://app.example');
    return Object.fromEntries(config.hosting.headers
      .filter(rule => posix.matchesGlob(pathname, rule.source))
      .flatMap(rule => rule.headers.map(header => [header.key, header.value])));
  };

  for (const route of ['/open/team/join-channel?code=sample', '/teams/join?channelCode=sample']) {
    assert.equal(headers(route)['Cache-Control'], 'no-store', route);
    assert.equal(headers(route)['Referrer-Policy'], 'no-referrer', route);
  }
  assert.equal(headers('/assets/app.js')['Cache-Control'], 'public,max-age=31536000,immutable');
});

test('cutover refuses mixed emulator and cloud targets before opening either service', async () => {
  const live = { project: 'test-project', bucket: 'test-publications' };
  const demo = { ...live, project: 'demo-test-project' };
  const firestore = { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' };
  const firebaseStorage = { FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199' };
  const cloudStorage = { STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199' };

  await assert.rejects(verifyCutoverTarget(live, { environment: firebaseStorage }), /STORAGE_EMULATOR_REQUIRES_FIRESTORE_EMULATOR/u);
  await assert.rejects(verifyCutoverTarget(live, { environment: cloudStorage }), /STORAGE_EMULATOR_REQUIRES_FIRESTORE_EMULATOR/u);
  await assert.rejects(verifyCutoverTarget(demo, { environment: firestore }), /EMULATOR_REQUIRES_LOCAL_STORAGE/u);
  await assert.rejects(verifyCutoverTarget(demo, { environment: {} }), /DEMO_PROJECT_REQUIRES_FIRESTORE_EMULATOR/u);
  await assert.rejects(verifyCutoverTarget(live, { environment: { ...firestore, ...firebaseStorage } }), /EMULATOR_REQUIRES_DEMO_PROJECT/u);
  await verifyCutoverTarget(demo, { environment: { ...firestore, ...firebaseStorage } });
  await verifyCutoverTarget(demo, { environment: { ...firestore, ...cloudStorage } });
  await verifyCutoverTarget({ project: demo.project }, { environment: firestore });
});

test('cloud cutover verifies the bucket against the exact project Functions configuration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'team-cutover-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = { project: 'test-project', bucket: 'test-publications' };
  const options = {
    environment: { LINGXI_DATASET_PAGES_BUCKET: target.bucket },
    functionsDirectory: pathToFileURL(directory + sep),
  };
  await assert.rejects(verifyCutoverTarget(target, options), /TEAM_CUTOVER_BUCKET_UNVERIFIED/u);
  await writeFile(join(directory, `.env.${target.project}`), 'LINGXI_DATASET_PAGES_BUCKET="test-publications"\n');
  await assert.rejects(verifyCutoverTarget({ ...target, bucket: 'another-bucket' }, options), /TEAM_CUTOVER_BUCKET_MISMATCH/u);
  await verifyCutoverTarget(target, options);
});
