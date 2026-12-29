import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getDatabase } from 'firebase-admin/database';
import { createAccountsHandler, sweepDeletions } from '../src/account-deletion.mjs';
import { cleanupAccount } from '../src/account-cleanup.mjs';
import { recordReport } from '../src/safety-reports.mjs';

const { FIRESTORE_EMULATOR_HOST: firestore, FIREBASE_DATABASE_EMULATOR_HOST: rtdb } = process.env;

test('the account worker fences a synthetic user, respects peer data and requires review before removal',
  { skip: !firestore || !rtdb, timeout: 60000 }, async t => {
    for (const host of [firestore, rtdb]) assert.match(host, /^(127\.0\.0\.1|localhost):\d+$/u);
    const projectId = 'demo-lingxi-user-cleanup';
    const app = initializeApp({ projectId, databaseURL: 'https://' + projectId + '.firebaseio.com' }, randomUUID());
    const db = getFirestore(app), push = getFirestore(app, 'push-notifications'), remote = getDatabase(app);
    t.after(async () => { await Promise.all([db.terminate(), push.terminate()]); await deleteApp(app); });
    const uid = randomUUID(), peer = randomUUID(), requestId = randomUUID();
    let clock = 2000000000000, deleted = false, revoked = false;
    const user = { uid, disabled: false, providerData: [{ providerId: 'password' }],
      metadata: { creationTime: new Date(clock - 3600000).toUTCString() } };
    const auth = {
      verifyIdToken: async () => ({ uid, auth_time: clock / 1000, firebase: { sign_in_provider: 'password' } }),
      getUser: async () => user,
      updateUser: async (key, patch) => { assert.equal(key, uid); return Object.assign(user, patch); },
      revokeRefreshTokens: async key => { assert.equal(key, uid); revoked = true; },
      deleteUser: async key => { assert.equal(key, uid); deleted = true; },
    };
    const deps = { db, auth, remote, now: () => clock, origins: [], cleanup: key => cleanupAccount(db, push, key) };
    const handle = createAccountsHandler(deps);
    const request = async (method, authorization) => {
      const res = { set() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
      await handle({ path: '/v1/account/deletion', method, headers: { authorization },
        body: { confirm: true, requestId }, is: () => true }, res);
      return res;
    };
    const profile = db.doc('profiles/' + uid), personal = db.doc('users/' + uid + '/settings/private');
    const queue = db.doc('accountDeletionRequests/' + uid), peerProfile = db.doc('profiles/' + peer);
    const install = push.doc('pushInstallations/' + uid), rotated = push.doc('pushRegistrationClaims/' + uid);
    const report = { reportId: randomUUID(), kind: 'ai', reason: 'privacy', details: 'Synthetic report' };
    await Promise.all([
      profile.set({ uid }), personal.set({ created: true }), peerProfile.set({ uid: peer }),
      install.set({ uid, registrationHash: uid }), rotated.set({ installationId: peer }),
      remote.ref('remote-control/' + uid).set({ connected: true }),
    ]);
    assert.equal(await recordReport(db, report, uid, null, clock), 200);
    const response = await request('POST', 'Bearer synthetic');
    assert.equal(response.code, 202);
    assert.equal(user.disabled && revoked, true);
    assert.equal((await remote.ref('remote-control/' + uid).get()).exists(), false);
    assert.equal((await remote.ref('accountDeletionRequests/' + uid).get()).val(), true);
    assert.equal(await recordReport(db, report, uid, null, clock), 403);
    await sweepDeletions(deps);
    const job = (await queue.get()).data();
    assert.equal(job.status, 'review_required');
    assert.equal((await profile.get()).exists || (await personal.get()).exists || (await install.get()).exists, false);
    assert.equal((await rotated.get()).get('installationId'), peer);
    assert.equal((await peerProfile.get()).get('uid'), peer);
    assert.equal((await db.collection('safetyReports').where('reporterUid', '==', uid).get()).size, 0);
    const status = async () => (await request('GET', 'DeletionReceipt ' + requestId)).data.status;
    assert.equal(await status(), 'review_required');
    assert.equal(deleted, false);
    await queue.update({ nextAt: clock, reviews: { sharedContent: true, ownership: true, externalSystems: true, retention: true } });
    await sweepDeletions(deps);
    await sweepDeletions(deps);
    assert.equal(deleted, false);
    clock += 2 * 3600000;
    await sweepDeletions(deps);
    assert.equal(deleted, true);
    assert.equal((await queue.get()).exists, false);
    assert.equal(await status(), 'completed');
    clock += 31 * 86400000;
    await sweepDeletions(deps);
    assert.equal(await status(), 'none');
  });
