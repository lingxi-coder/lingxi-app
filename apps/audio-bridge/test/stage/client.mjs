import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const fromFirebase = createRequire(new URL('../../../firebase/package.json', import.meta.url));
const { initializeApp, deleteApp } = fromFirebase('firebase-admin/app');
const { getFirestore } = fromFirebase('firebase-admin/firestore');
const { getAuth } = fromFirebase('firebase-admin/auth');

export const projectId = 'demo-lingxi-voice';
export const origin = 'https://' + projectId + '.web.app';
export async function connectStage() {
  const directory = process.env.ROOM_STAGE_DIR;
  assert.ok(directory && process.env.GCLOUD_PROJECT === projectId);
  const ports = JSON.parse(readFileSync(join(directory, 'ports.json'), 'utf8'));
  for (const port of Object.values(ports)) assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const local = (key) => '127.0.0.1:' + ports[key];
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, local('firestore'));
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, local('auth'));
  assert.ok(!process.env.GOOGLE_APPLICATION_CREDENTIALS);
  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  const url = 'http://' + local('hosting') + '/v1/teams/voice';
  const tokens = new Map();
  async function identity(uid) {
    if (!tokens.has(uid)) {
      const token = await getAuth(app).createCustomToken(uid);
      const res = await fetch(
        'http://' + local('auth') + '/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo',
        {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, returnSecureToken: true }),
        },
      );
      assert.equal(res.status, 200, 'local sign-in failed');
      const { idToken } = await res.json();
      assert.equal((await getAuth(app).verifyIdToken(idToken, true)).uid, uid);
      tokens.set(uid, idToken);
    }
    return tokens.get(uid);
  }
  async function call(uid, body, status = 200) {
    const headers = { 'Content-Type': 'application/json', Origin: origin };
    if (uid) headers.Authorization = 'Bearer ' + (await identity(uid));
    const response = await fetch(url, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(body) });
    assert.equal(response.status, status, 'Teams API ' + body.action + ' HTTP ' + response.status);
    return response.json();
  }
  async function close() {
    tokens.clear();
    await db.terminate();
    await deleteApp(app);
  }
  return { db, ports, identity, call, close, local, directory };
}
