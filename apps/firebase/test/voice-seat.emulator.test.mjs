import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { voiceSeat } from '../src/voice-seat.mjs';
import { TeamsStore, createTeamsHandler, teamsHttpRequest } from '../src/teams.mjs';

const local = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
test(
  'one account can reserve only one Agent, and only its private authority can publish and release',
  { skip: !local },
  async (t) => {
    const app = initializeApp({ projectId: 'demo-lingxi-voice6' }, 'seat-' + randomUUID());
    const db = getFirestore(app);
    t.after(async () => {
      await db.terminate();
      await deleteApp(app);
    });
    const uid = 'user-' + randomUUID(),
      origin = 'https://fixture.invalid';
    const http = createTeamsHandler({
      store: new TeamsStore(db),
      origins: [origin],
      verifyToken: async () => ({ uid }),
    });
    async function post(body) {
      return http(
        teamsHttpRequest(
          new URL('/v1/teams/voice', origin),
          'POST',
          { Authorization: 'Bearer test-only', Origin: origin },
          Buffer.from(JSON.stringify(body)),
        ),
      );
    }
    const claim = () => ({
      action: 'claim',
      id: randomUUID(),
      proof: randomBytes(32).toString('base64url'),
      label: 'Device',
      bot: 'bot',
      model: 'voice',
    });
    const attempts = [claim(), claim()];
    const result = await Promise.all(attempts.map(async (body) => (await post(body)).json()));
    assert.equal(result.filter((x) => x.ok).length, 1);
    const { id, proof } = attempts[result.findIndex((x) => x.ok)];
    const current = async () => (await db.doc('users/' + uid + '/voiceState/current').get()).data();
    assert.ok(!JSON.stringify(await current()).includes(proof));
    assert.equal((await post({ action: 'release', id, proof: claim().proof })).status, 200);
    assert.ok(await current());
    assert.deepEqual(await voiceSeat(db, uid, { action: 'publish', id, proof, label: 'Desktop' }), { ok: true });
    assert.equal((await post({ action: 'inspect', uid: 'other' })).status, 400);
    assert.equal(
      (await post({ action: 'offer', id, label: 'web', conn: 'a'.repeat(22), sdp: 'v=0\nm=audio 9' })).status,
      400,
    );
    assert.equal((await voiceSeat(db, uid, { action: 'inspect' })).id, id);
    assert.equal((await voiceSeat(db, 'other', { action: 'inspect' })).available, true);
    assert.deepEqual(await voiceSeat(db, uid, { action: 'release', id, proof }), { ok: true });
    assert.equal(await current(), undefined);
    const next = claim();
    await voiceSeat(db, uid, next);
    assert.equal((await voiceSeat(db, uid, { action: 'release', id, proof })).ok, false);
    assert.equal((await current()).id, next.id);
    await voiceSeat(db, uid, { action: 'release', id: next.id, proof: next.proof });
  },
);
