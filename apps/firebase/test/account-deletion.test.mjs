import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { advanceDeletion, createAccountsHandler, revokeApple, sweepDeletions } from '../src/account-deletion.mjs';
import { cleanupAccount } from '../src/account-cleanup.mjs';
import { FriendsStore, pairKey, pairTeamId } from '../src/friends.mjs';

const uid = 'alice', peer = 'bob';
const key = 'accountDeletionRequests/' + uid;
const id = randomUUID(), body = { confirm: true, requestId: id };
const day = 86_400_000;

function memoryDb(seed = {}) {
  const rows = new Map(Object.entries(seed));
  const field = (value, name) => name.split('.').reduce((record, part) => record?.[part], value);
  const update = (ref, changes) => {
    assert.ok(rows.has(ref.path), 'missing ' + ref.path);
    const current = { ...rows.get(ref.path) };
    for (const [name, value] of Object.entries(changes)) {
      const parts = name.split('.'), leaf = parts.pop();
      const record = parts.reduce((parent, part) => (parent[part] = { ...parent[part] }), current);
      if (value === FieldValue.delete()) delete record[leaf];
      else record[leaf] = value;
    }
    rows.set(ref.path, current);
  };
  const snapshot = ref => {
    const data = rows.get(ref.path);
    return { id: ref.id, ref, exists: !!data, data: () => data, get: name => field(data, name), updateTime: 1 };
  };
  const doc = path => ({
    path, id: path.split('/').at(-1), get() { return snapshot(this); },
    delete() { rows.delete(path); }, update(value) { update(this, value); },
    collection: name => collection(path + '/' + name),
    listCollections: () => [...new Set([...rows.keys()].filter(p => p.startsWith(path + '/'))
      .map(p => p.slice(path.length + 1).split('/')[0]))].map(name => collection(path + '/' + name)),
  });
  const collection = (path, filters = [], limit = Infinity) => ({
    path, id: path.split('/').at(-1), doc: name => doc(path + '/' + name),
    where: (name, op, value) => collection(path, [...filters, record => {
      const v = field(record, name);
      if (op === 'array-contains') return v?.includes(value);
      if (op === '<=') return v <= value;
      assert.equal(op, '==');
      return v === value;
    }], limit),
    limit: n => collection(path, filters, n), select() { return this; },
    get() {
      const docs = [...rows.keys()].filter(p => p.startsWith(path + '/') && !p.slice(path.length + 1).includes('/')
        && filters.every(filter => filter(rows.get(p)))).slice(0, limit).map(p => snapshot(doc(p)));
      return { size: docs.length, empty: !docs.length, docs };
    },
  });
  let serial = Promise.resolve();
  const db = {
    rows, doc, collection,
    runTransaction(fn) {
      const result = serial.then(async () => {
        const writes = [];
        const value = await fn({
          get: ref => ref.get(), getAll: (...refs) => refs.map(snapshot),
          create: (ref, row) => writes.push(() => { assert.ok(!rows.has(ref.path)); rows.set(ref.path, row); }),
          set: (ref, row) => writes.push(() => rows.set(ref.path, row)),
          update: (ref, row) => writes.push(() => update(ref, row)),
          delete: ref => writes.push(() => rows.delete(ref.path)),
        });
        for (const write of writes) write();
        return value;
      });
      serial = result.catch(() => {});
      return result;
    },
    batch: () => ({ delete: ref => ref.delete(), commit() {} }),
    recursiveDelete(ref) {
      for (const k of rows.keys()) if (k === ref.path || k.startsWith(ref.path + '/')) rows.delete(k);
    },
  };
  return db;
}

function fixture() {
  const db = memoryDb(), calls = [];
  const f = { time: 2_000_000_000_000, calls, db, now: () => f.time, job: () => db.rows.get(key) };
  f.claims = { uid, auth_time: f.time / 1000, firebase: { sign_in_provider: 'password' } };
  f.user = { uid, metadata: { creationTime: new Date(f.time - day).toUTCString() }, providerData: [{ providerId: 'password' }] };
  f.auth = {
    verifyIdToken: (token, check) => {
      assert.equal(check, true);
      if (token !== 'token' || f.user?.disabled) throw Error('invalid credential');
      return f.claims;
    },
    async getUser() {
      if (!f.user) throw Object.assign(Error(), { code: 'auth/user-not-found' });
      return f.user;
    },
    updateUser(id, patch) { assert.equal(id, uid); calls.push('disable'); return Object.assign(f.user, patch); },
    revokeRefreshTokens(id) { assert.equal(id, uid); calls.push('revoke'); },
    deleteUser(id) { assert.equal(id, uid); calls.push('delete'); f.user = null; },
  };
  f.remote = { ref: () => ({ update: patch => calls.push(patch) }) };
  f.cleanup = async id => { assert.equal(id, uid); calls.push('cleanup'); return { owners: [] }; };
  f.revoke = (...args) => f.apple(...args);
  f.send = async (data = body, auth = 'Bearer token', extra = {}) => {
    const handler = createAccountsHandler({ ...f, origins: ['https://example.test'] });
    const res = {
      headers: {}, set(h, v) { this.headers[h] = v; }, status(n) { this.code = n; return this; },
      json(value) { this.value = value; }, send() {},
    };
    await handler({ path: '/v1/account/deletion', body: data, method: 'POST', is: () => true,
      headers: { authorization: auth }, ...extra }, res);
    assert.match(res.headers['Cache-Control'], /no-store/);
    return res;
  };
  f.get = async (secret = id) => (await f.send(null, 'DeletionReceipt ' + secret, { method: 'GET' })).value;
  f.approve = () => {
    const job = f.job();
    job.nextAt = f.now();
    for (const name of Object.keys(job.reviews)) job.reviews[name] = true;
  };
  return f;
}

test('requires an explicit confirmation for the current account and a fresh provider sign-in', async () => {
  const f = fixture();
  assert.equal((await f.send(null, '', { method: 'OPTIONS' })).code, 204);
  assert.equal((await f.send(null, 'Bearer token', { method: 'GET' })).value.status, 'none');
  assert.equal((await f.send(body, 'Bearer invalid')).code, 401);
  assert.equal((await f.send(body, 'DeletionReceipt ' + id)).code, 401);
  assert.equal((await f.send(body, '', { headers: { origin: 'https://invalid.test' } })).code, 403);
  assert.equal((await f.send(body, '', { rawBody: Buffer.alloc(8193) })).code, 400);
  for (const data of [{ ...body, uid: peer }, { ...body, confirm: false }, { confirm: true }, { ...body, requestId: 'abc' }])
    assert.equal((await f.send(data)).code, 400);
  f.claims.firebase.sign_in_provider = 'custom';
  assert.equal((await f.send()).value.error, 'recent_login_required');
  f.claims.firebase.sign_in_provider = 'google.com';
  f.claims.auth_time -= 301;
  assert.equal((await f.send()).value.error, 'recent_login_required');
  f.claims.auth_time = f.time / 1000 - 1;
  f.user.metadata.creationTime = new Date(f.time).toUTCString();
  assert.equal((await f.send()).value.error, 'recent_login_required');
  f.claims.uid = 'alice/other';
  assert.equal((await f.send()).code, 401);
  assert.deepEqual(f.calls, []);
  assert.equal(f.db.rows.size, 0);
});

test('linked Apple accounts require successful revocation without storing either credential', async () => {
  const f = fixture();
  f.user.providerData.push({ providerId: 'apple.com', uid: 'apple-account-a' });
  const data = { ...body, appleAccessToken: 'apple-secret' };
  assert.equal((await f.send(data)).value.error, 'apple_authorization_required');
  f.claims.firebase = { sign_in_provider: 'apple.com', identities: { 'apple.com': ['apple-account-a'] } };
  assert.equal((await f.send()).value.error, 'apple_authorization_required');
  f.apple = (...args) => revokeApple(...args, 'fake-key', async () => ({ ok: false }));
  assert.equal((await f.send(data)).value.error, 'apple_revocation_unavailable');
  assert.equal(f.db.rows.size, 0);
  let invoked = false;
  f.apple = (...args) => revokeApple(...args, 'fake-key', async (url, request) => {
    assert.equal(url, 'https://identitytoolkit.googleapis.com/v2/accounts:revokeToken?key=fake-key');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), {
      token: 'apple-secret', tokenType: 'ACCESS_TOKEN', providerId: 'apple.com', idToken: 'token',
    });
    invoked = true;
    return { ok: true };
  });
  assert.equal((await f.send(data)).code, 202);
  assert.ok(invoked);
  assert.match(f.job().appleSubjectDigest, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(JSON.stringify([...f.db.rows]), /apple-secret|token|fake-key|apple-account-a/u);
});

test('parallel requests serialize, revoke sessions and isolate read-only receipts', async () => {
  const f = fixture();
  const responses = await Promise.all([f.send(), f.send()]);
  assert.ok(responses.some(res => res.code === 202));
  assert.equal(f.db.rows.size, 2);
  assert.deepEqual(f.calls, ['disable', 'revoke', { 'accountDeletionRequests/alice': true, 'remote-control/alice': null }]);
  assert.deepEqual(await f.get(), { status: 'pending', requestId: id });
  assert.deepEqual(await f.get(randomUUID()), { status: 'none' });
  f.user.disabled = false;
  f.claims.uid = f.user.uid = peer;
  assert.equal((await f.send()).code, 409);
  assert.equal(f.db.rows.size, 2);
});

test('retry recovers failed revocation step and expired leases without trusting a replacement UID', async () => {
  const f = fixture();
  const revoke = f.auth.revokeRefreshTokens;
  f.auth.revokeRefreshTokens = () => { throw Error('private error'); };
  assert.equal((await f.send()).value.status, 'failed');
  assert.equal(f.job().stage, 'lock');
  f.auth.revokeRefreshTokens = revoke;
  f.time = f.job().nextAt;
  await sweepDeletions(f);
  assert.equal(f.job().stage, 'cleanup');
  f.job().lease = 'stale';
  f.job().nextAt = f.time + 100;
  assert.equal(await advanceDeletion(f, uid), undefined);
  f.time += 101;
  f.user.metadata.creationTime = 'replacement';
  await sweepDeletions(f);
  assert.equal((await f.get()).status, 'review_required');
  assert.equal(f.job().identityIssue, 'registration_changed');
  assert.ok(!f.calls.includes('delete') && !f.calls.includes('cleanup'));
});

test('shared ownership blocks finalization even after review and completed receipts expire', async () => {
  const f = fixture();
  await f.send();
  let owners = ['team_abc'];
  f.cleanup = async () => ({ owners });
  await sweepDeletions(f);
  assert.deepEqual(f.job().ownerTeams, owners);
  assert.equal((await f.get()).status, 'review_required');
  f.approve();
  await sweepDeletions(f);
  assert.equal((await f.get()).status, 'review_required');
  assert.ok(f.user.disabled);
  owners = [];
  f.approve();
  await sweepDeletions(f);
  await sweepDeletions(f);
  assert.equal(f.job().stage, 'finalize');
  assert.ok(f.user.disabled);
  f.time += 120 * 60_000;
  await sweepDeletions(f);
  assert.equal(f.job(), undefined);
  assert.equal(f.user, null);
  assert.deepEqual(f.calls.at(-1), { 'accountDeletionRequests/alice': null, 'remote-control/alice': null });
  assert.deepEqual(await f.get(), { status: 'completed', requestId: id });
  assert.doesNotMatch(JSON.stringify([...f.db.rows]), /alice|first/u);
  f.time += 30 * day;
  assert.deepEqual(await f.get(), { status: 'none' });
  await sweepDeletions(f);
  assert.equal(f.db.rows.size, 0);
});

test('retries after partial completion tolerate a missing Auth account', async () => {
  const f = fixture();
  await f.send();
  await sweepDeletions(f);
  f.approve();
  await sweepDeletions(f);
  f.time += day;
  const remote = f.remote;
  f.remote = { ref() { throw Error(); } };
  await assert.rejects(sweepDeletions(f));
  assert.equal(f.user, null);
  assert.equal((await f.get()).status, 'failed');
  f.remote = remote;
  f.time = f.job().nextAt;
  await sweepDeletions(f);
  assert.equal((await f.get()).status, 'completed');
  assert.equal(f.calls.filter(v => v === 'delete').length, 1);
});

test('cleanup removes only personal roots, releases owned claims, and preserves team content', async () => {
  const pair = pairTeamId(uid, peer, 1);
  const db = memoryDb({
    'profiles/alice': { handleLower: 'abc' }, 'handles/abc': { uid: peer },
    'friendCodes/current': { uid }, 'friendCodes/rotated': { uid, revoked: true },
    'friendCodes/other': { uid: peer }, 'users/alice/skillLibraries/default': { content: 'private' },
    'users/bob/skillLibraries/default': { content: 'keep' },
    'llmVault/alice/providers/secret': {}, 'llmVault/bob/providers/secret': {},
    'users/alice/teams/team_abc': { role: 'owner' }, 'teams/team_abc/members/alice': { role: 'owner' },
    'teams/team_abc/members/bob': { role: 'member' }, 'teams/team_abc/invites/foo': { createdBy: uid, revoked: false },
    'teams/team_abc/uploads/draft': { state: 'verified', uploader: { uid }, openBy: uid },
    'teams/team_abc/uploads/sent': { state: 'attached', uploader: { uid } },
    'teams/team_abc/conversations/thread/messages/one': { text: 'keep' },
    'serviceReports/a': { reporter: uid, state: 'open' },
    'safetyReports/a': { reporterUid: uid, state: 'open' },
    'safetyReports/b': { reporterUid: peer },
    ['friendships/' + pairKey(uid, peer)]: { state: 'friends', uids: [uid, peer], teamId: pair, epoch: 1 },
    'users/bob/friends/alice': { state: 'friends' }, 'users/alice/friends/bob': { state: 'friends' },
    ['teams/' + pair]: { state: 'active', kind: 'pair' },
    ['teams/' + pair + '/conversations/friend_chat/messages/one']: { text: 'keep' },
  });
  const push = memoryDb({
    'pushInstallations/first': { uid, registrationHash: 'one' },
    'pushInstallations/second': { uid, registrationHash: 'two' },
    'pushInstallations/third': { uid: peer, registrationHash: 'three' },
    'pushRegistrationClaims/one': { installationId: 'first' },
    'pushRegistrationClaims/two': { installationId: 'third' },
  });
  const result = await cleanupAccount(db, push, uid);
  assert.deepEqual(result, { more: false, owners: ['team_abc'] });
  for (const removed of ['profiles/alice', 'friendCodes/current', 'friendCodes/rotated', 'users/alice/skillLibraries/default',
    'llmVault/alice/providers/secret', 'users/bob/friends/alice', 'friendships/' + pairKey(uid, peer)])
    assert.equal(db.rows.has(removed), false, removed);
  for (const kept of ['handles/abc', 'friendCodes/other', 'users/alice/teams/team_abc', 'teams/team_abc/members/bob',
    'users/bob/skillLibraries/default', 'llmVault/bob/providers/secret', 'teams/team_abc/conversations/thread/messages/one',
    'teams/' + pair + '/conversations/friend_chat/messages/one']) assert.ok(db.rows.has(kept), kept);
  assert.equal(db.rows.get('teams/team_abc/invites/foo').revoked, true);
  assert.equal(db.rows.get('teams/team_abc/uploads/draft').state, 'cancelled');
  assert.equal(db.rows.get('teams/team_abc/uploads/sent').state, 'attached');
  assert.deepEqual(db.rows.get('safetyReports/a'), { state: 'open' });
  assert.deepEqual(db.rows.get('safetyReports/b'), { reporterUid: peer });
  assert.deepEqual(db.rows.get('serviceReports/a'), { state: 'open' });
  assert.deepEqual([...push.rows.keys()], ['pushInstallations/third', 'pushRegistrationClaims/two']);
  assert.deepEqual(await cleanupAccount(db, push, uid), result);
});

test('a disabled account cannot be rediscovered via the verified email fallback', async () => {
  const auth = { getUserByEmail: async () => ({ uid, disabled: true, emailVerified: true }) };
  assert.equal(await new FriendsStore({}, Date.now, { auth }).byEmail('private@example.test'), undefined);
});

test('large pages restart safely and do not drop unprocessed device rows', async () => {
  const db = memoryDb(), push = memoryDb();
  for (let i = 0; i < 51; i++) push.rows.set('pushInstallations/device' + i, { uid });
  assert.deepEqual(await cleanupAccount(db, push, uid), { more: true });
  assert.equal(push.rows.size, 1);
  assert.deepEqual(await cleanupAccount(db, push, uid), { more: false, owners: [] });
  assert.equal(push.rows.size, 0);
});

test('uses team and service lifecycle operations without transferring bots or erasing peer history', async () => {
  const db = memoryDb({
    'teams/team_123': { state: 'active', kind: 'ordinary', memberCount: 2 },
    'users/alice/teams/team_123': { role: 'member', generation: 1 },
    'teams/team_123/members/alice': { role: 'member', generation: 1 },
    'teams/team_123/members/bob': { role: 'owner', generation: 1 },
    'teams/team_123/sharedBots/mine': { identity: { state: 'published', maintainer: { uid, generation: 1 }, revision: 1 } },
    'teams/team_123/sharedBots/peer': { identity: { state: 'published', maintainer: { uid: peer, generation: 1 }, revision: 1 } },
    'services/s_123456': { publisher: uid, kind: 'service', state: 'active', online: true, revision: 1 },
    'services/s_123456/conversations/chat/messages/one': { text: 'keep' },
    'services/s_654321': { publisher: peer, kind: 'service', state: 'active', online: true, revision: 1 },
    'services/s_654321/members/alice': { role: 'member', generation: 1 },
    'serviceUsers/alice/entered/s_654321': { enteredAt: 1 },
  });
  const result = await cleanupAccount(db, memoryDb(), uid);
  assert.deepEqual(result, { more: false, owners: [] });
  assert.equal(db.rows.get('teams/team_123/sharedBots/mine').identity.state, 'paused');
  assert.equal(db.rows.get('teams/team_123/sharedBots/peer').identity.state, 'published');
  assert.equal(db.rows.get('teams/team_123').memberCount, 1);
  assert.equal(db.rows.get('teams/team_123/members/bob').role, 'owner');
  assert.equal(db.rows.has('teams/team_123/members/alice'), false);
  assert.equal(db.rows.get('services/s_123456').state, 'withdrawn');
  assert.equal(db.rows.get('services/s_123456/conversations/chat/messages/one').text, 'keep');
  assert.equal(db.rows.get('services/s_654321').state, 'active');
  assert.equal(db.rows.has('services/s_654321/members/alice'), false);
  assert.equal(db.rows.get('services/s_654321/entitlements/alice').generation, 1);
});

function appleFixture() {
  const f = fixture();
  const provider = { providerId: 'apple.com', uid: 'apple-account-a' };
  f.user.providerData.push(provider);
  f.claims.firebase = { sign_in_provider: 'apple.com', identities: { 'apple.com': [provider.uid] } };
  f.swap = () => { provider.uid = 'apple-account-b'; };
  f.apple = () => { f.calls.push('apple'); };
  f.submit = () => f.send({ ...body, appleAccessToken: 'apple-secret' });
  return f;
}

test('Apple sign-in claims must attest to exactly the current linked identity', async () => {
  const f = appleFixture();
  for (const identities of [undefined, {}, { 'apple.com': [] }, { 'apple.com': 'apple-account-a' },
    { 'apple.com': ['apple-account-b'] }, { 'apple.com': ['apple-account-a', 'apple-account-b'] }]) {
    f.claims.firebase.identities = identities;
    assert.equal((await f.submit()).value.error, 'apple_authorization_required');
  }
  f.claims.firebase.identities = { 'apple.com': ['apple-account-a'] };
  f.user.providerData.pop();
  assert.equal((await f.submit()).value.error, 'apple_authorization_required');
  f.user.providerData.push({ providerId: 'apple.com' });
  assert.equal((await f.submit()).value.error, 'apple_authorization_required');
  assert.equal(f.db.rows.size, 0);
  assert.deepEqual(f.calls, []);
});

test('Apple A changing to B before lock leaves an operator hold that cannot be approved away', async () => {
  const f = appleFixture();
  f.apple = f.swap;
  assert.deepEqual((await f.submit()).value, { status: 'review_required', requestId: id });
  assert.equal(f.job().identityIssue, 'apple_identity_changed');
  assert.equal(f.job().stage, 'identity_review');
  assert.equal(f.job().nextAt, undefined);
  f.time += day;
  await sweepDeletions(f);
  assert.deepEqual(f.calls, []);
  f.job().reviews = { ownership: true, externalSystems: true, sharedContent: true, retention: true };
  f.job().nextAt = f.now();
  await sweepDeletions(f);
  assert.equal(f.job().nextAt, undefined);
  assert.deepEqual(f.job().reviews, {});
  assert.deepEqual(f.calls, []);
  assert.doesNotMatch(JSON.stringify([...f.db.rows]), /apple-account-|apple-secret|token/u);
});

test('an identity change during suspension stops subsequent revocations and erasure', async () => {
  const f = appleFixture();
  const update = f.auth.updateUser;
  f.auth.updateUser = (...args) => { f.swap(); return update(...args); };
  assert.equal((await f.submit()).value.status, 'review_required');
  assert.deepEqual(f.calls, ['apple', 'disable']);
  assert.equal(f.job().lockedAt, null);
});

test('a retry checks Apple identity again before touching personal data or accepting an approval', async () => {
  const f = appleFixture();
  await f.submit();
  f.cleanup = async () => { throw Error('private error'); };
  await assert.rejects(sweepDeletions(f), /retry/);
  f.swap();
  f.time = f.job().nextAt;
  f.cleanup = async () => { assert.fail('cleanup after identity change'); };
  await sweepDeletions(f);
  assert.equal(f.job().stage, 'identity_review');
  assert.equal((await f.get()).status, 'review_required');

  const g = appleFixture();
  await g.submit();
  await sweepDeletions(g);
  g.approve();
  g.cleanup = async () => { g.swap(); return { owners: [] }; };
  await sweepDeletions(g);
  assert.equal(g.job().stage, 'identity_review');
  assert.deepEqual(g.job().reviews, {});
  assert.equal(g.job().lockedAt, null);
});

test('after final approval, switching Apple identities halts deletion even after two hours', async () => {
  const f = appleFixture();
  await f.submit();
  await sweepDeletions(f);
  f.approve();
  await sweepDeletions(f);
  assert.equal(f.job().stage, 'finalize');
  f.swap();
  f.time += day;
  await sweepDeletions(f);
  assert.equal(f.job().stage, 'identity_review');
  assert.ok(!f.calls.includes('delete'));
  assert.deepEqual(f.job().reviews, {});
  assert.equal(f.job().lockedAt, null);
});

test('the minimum suspension restarts after identity review, even if scheduled early', async () => {
  const f = fixture();
  await f.send();
  await sweepDeletions(f);
  f.approve();
  await sweepDeletions(f);
  f.time += day;
  f.user.metadata.lastSignInTime = new Date(f.time).toUTCString();
  await sweepDeletions(f);
  assert.equal(f.job().identityIssue, 'session_changed');
  f.job().nextAt = f.now(); // Authorized operator resumes the original verified identity.
  await sweepDeletions(f);
  assert.equal(f.job().lockedAt, f.now());
  await sweepDeletions(f);
  f.approve();
  await sweepDeletions(f);
  f.time += 120 * 60_000 - 1;
  f.job().nextAt = f.now();
  await sweepDeletions(f);
  assert.ok(f.user.disabled);
  assert.equal(f.job().nextAt, f.time + 1);
  f.time += 1;
  await sweepDeletions(f);
  assert.equal(f.user, null);
});

test('a bearer GET never discloses the receipt, and pre-registration tokens cannot read status', async () => {
  const f = fixture();
  f.auth.updateUser = () => { throw Error('deferred lock'); };
  assert.equal((await f.send()).value.status, 'failed');
  const get = () => f.send(null, 'Bearer token', { method: 'GET' });
  assert.deepEqual((await get()).value, { status: 'failed' });
  assert.equal((await f.send({ ...body, requestId: randomUUID() })).code, 409);
  f.claims.auth_time -= 301;
  assert.deepEqual((await get()).value, { status: 'failed' });
  assert.equal((await f.send()).code, 401);
  f.claims.auth_time = (f.time - day) / 1000 - 1;
  assert.equal((await get()).code, 401);
  assert.deepEqual(await f.get(), { status: 'failed', requestId: id });
});
