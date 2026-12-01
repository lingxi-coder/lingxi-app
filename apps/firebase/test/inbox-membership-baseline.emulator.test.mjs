import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { membershipReadBaseline } from '../src/inbox-membership-baseline.mjs';

test('cold admission retains the lowest matching sequence across reordered timestamp pages',
  { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 30_000 }, async () => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST, /^(127\.0\.0\.1|localhost):\d+$/u);
    const app = initializeApp({ projectId: 'demo-lingxi-membership-baseline' });
    const db = getFirestore(app);
    try {
      const thread = db.collection('baseline-fixtures').doc();
      const messages = thread.collection('messages'), batch = db.batch();
      const start = Date.now();
      const create = (seq, at) => batch.create(messages.doc(`message-${seq}`), { seq, createdAt: new Date(at) });
      for (let seq = 1; seq <= 200; seq++) create(seq, start - 1);
      for (let seq = 202; seq <= 272; seq++) create(seq, start);
      create(201, start + 1);
      await batch.commit();

      const cost = { logicalCanonicalReads: 0 };
      const baseline = joinedAt => db.runTransaction(tx => membershipReadBaseline(tx, thread, 272, joinedAt, cost),
        { readOnly: true });
      assert.equal(await baseline(start), 200);
      assert.equal(cost.logicalCanonicalReads, 65, 'the overflow page projects only smaller sequence candidates');
      assert.equal(await baseline(start + 2), 272);
      assert.equal(cost.logicalCanonicalReads, 65, 'a recent join with no post-admission messages reads none');
    } finally {
      await db.terminate();
      await deleteApp(app);
    }
  });
