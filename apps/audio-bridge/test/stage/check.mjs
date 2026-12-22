import assert from 'node:assert/strict';
import { connectStage, projectId } from './client.mjs';
const s = await connectStage();
try {
  const site = await fetch('http://' + s.local('hosting') + '/teams', { redirect: 'error' });
  assert.equal(site.status, 200);
  const csp = site.headers.get('content-security-policy');
  assert.ok(csp?.includes('wss://' + s.local('voice')) && !csp.includes('wss://' + s.local('bots')));
  console.log('HOSTING_OK');
  const capabilities = { action: 'capabilities' };
  await s.call(null, capabilities, 401);
  assert.deepEqual(await s.call('Alice', capabilities), { rooms: true });
  console.log('TEAMS_API_OK');
  const root = 'http://' + s.local('firestore') + '/v1/projects/' + projectId + '/databases/(default)/documents/';
  async function access(uid, path, method = 'GET') {
    const response = await fetch(root + path, {
      method,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await s.identity(uid)) },
      ...(method === 'PATCH' ? { body: '{"fields":{}}' } : {}),
    });
    return response.status;
  }
  const key = 'users/Alice/voiceState/current';
  assert.equal(await access('Alice', key), 404);
  assert.equal(await access('Bob', key), 403);
  assert.equal(await access('Alice', key, 'PATCH'), 403);
  // An existing seat is owner-readable, but authority and admission
  // documents must stay private even for the user they refer to.
  const state = s.db.doc(key);
  await state.create({ ready: false, id: 'probe' });
  try {
    assert.equal(await access('Alice', key), 200);
    assert.equal(await access('Bob', key), 403);
    assert.equal(await access('Alice', key, 'DELETE'), 403);
    for (const path of ['voiceTickets/unavailable', 'voiceHostTickets/unavailable', 'voiceAuthorities/Alice']) {
      assert.equal(await access('Alice', path), 403);
      assert.equal(await access('Alice', path, 'PATCH'), 403);
    }
  } finally {
    await state.delete();
  }
  console.log('FIRESTORE_RULES_OK');
} finally {
  await s.close();
}
