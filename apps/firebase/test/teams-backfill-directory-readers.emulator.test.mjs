import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { applyDirectoryReaders, describeDirectoryReaders, planDirectoryReaders } from '../scripts/teams-backfill-directory-readers.mjs';
import { directoryReaders } from '../src/shared-bots.mjs';

const options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
const projectId = 'demo-lingxi-teams-t0';
let app, db, environment;

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':'); assert.ok(['127.0.0.1', 'localhost'].includes(host));
  environment = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port), rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8') } });
  app = initializeApp({ projectId }, 'teams-backfill-directory-readers-tests'); db = getFirestore(app);
});
beforeEach(async () => { await environment?.clearFirestore(); });
after(async () => { await environment?.cleanup(); await db?.terminate(); if (app) await deleteApp(app); });

test('the backfill gives each team and service Bot without readers the ones publish would, once', options, async () => {
  const maintainer = { uid: 'maintainer', generation: 1 }, member = { uid: 'member', generation: 2 };
  const everyone = { maintainer, usePolicy: { mode: 'all' } }, listed = { maintainer, usePolicy: { mode: 'listed', members: [member] } };
  const team = db.collection('teams').doc('directory-team'), service = db.collection('services').doc('directory-service');
  await team.collection('sharedBots').doc('everyone').set({ identity: everyone });
  await team.collection('sharedBots').doc('listed').set({ identity: listed });
  await team.collection('sharedBots').doc('current').set({ identity: everyone, directoryReaders: directoryReaders(everyone) });
  await service.collection('sharedBots').doc('hosted').set({ identity: everyone });
  const plan = await planDirectoryReaders(db);
  assert.equal(plan.scanned, 4); assert.equal(plan.set, 1);
  assert.deepEqual(Object.fromEntries(plan.updates.map(update => [update.ref.id, update.directoryReaders])),
    { everyone: directoryReaders(everyone), listed: directoryReaders(listed), hosted: directoryReaders(everyone) });
  assert.ok(directoryReaders(everyone).includes('public') && !directoryReaders(listed).includes('public'));
  assert.equal((await team.collection('sharedBots').doc('listed').get()).get('directoryReaders'), undefined, 'planning writes nothing');
  assert.match(describeDirectoryReaders(plan, false).join('\n'), /Dry run/u);
  assert.equal(await applyDirectoryReaders(db, plan.updates), 3);
  assert.deepEqual((await team.collection('sharedBots').doc('listed').get()).get('directoryReaders'), directoryReaders(listed));
  assert.equal((await planDirectoryReaders(db)).updates.length, 0, 'running it again finds nothing to do');
});
