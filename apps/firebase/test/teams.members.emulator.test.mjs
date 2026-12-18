import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, getDocs, collection, onSnapshot, query, where, documentId, limit } from 'firebase/firestore';
import { drainPresenceRepair, reconcilePresenceMembership, presenceShard, presenceShardCount, sweepMemberPresence, cleanTeamMembershipPage, createTeamsHandler, reconcileTeamMembershipCleanups, TeamsStore } from '../src/teams.mjs';

const projectId = 'demo-lingxi-teams-t0', options = { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 60000 };
let app, db, environment, store, now;
const owner = { uid: 'owner', name: 'Owner' }, alice = { uid: 'alice', name: 'Alice' };
const teamId = 'members-team';
const create = () => store.execute(owner, { action: 'create', teamId, name: 'Fixture team' });
const invite = (overrides = {}, actor = owner) => store.execute(actor, { action: 'invite', name: 'Fixture invitation', teamId,
  requestId: 'request01', role: 'member', maxUses: 10, ttlSeconds: 3600, ...overrides });
const join = (code, user = alice, requestId = randomUUID()) => store.execute(user, { action: 'join', code, requestId });
const client = uid => environment.authenticatedContext(uid).firestore();
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) return;
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  assert.ok(['127.0.0.1', 'localhost'].includes(host));
  environment = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port),
    rules: readFileSync(new URL('../../../infra/firebase/firestore.default.rules', import.meta.url), 'utf8') } });
  app = initializeApp({ projectId }, 'teams-member-tests'); db = getFirestore(app);
});
beforeEach(async () => {
  if (!environment) return;
  await environment.clearFirestore(); now = Date.now(); store = new TeamsStore(db, () => now);
});
after(async () => { await environment?.cleanup(); await db?.terminate(); if (app) await deleteApp(app); });

test('T1: team creation is idempotent, indexed and cannot overwrite another owner', options, async () => {
  await create(); await create();
  assert.deepEqual((await store.list(owner.uid)).teams, [{ id: teamId, name: 'Fixture team', memberCount: 1, role: 'owner', generation: 1, duties: ['editProfile','manageMembers','manageInvites','assignChannelDuties'] }]);
  await assert.rejects(store.execute(alice, { action: 'create', teamId, name: 'Fixture team' }), { code: 'TEAM_ID_CONFLICT' });
  assert.equal((await store.detail(owner.uid, teamId)).members.length, 1);
});
test('T1: concurrent joins honor the final invite use and retry consumes no second use', options, async () => {
  await create(); const { code } = await invite({ maxUses: 1 });
  const results = await Promise.allSettled([join(code), join(code, { uid: 'bob' }), join(code, { uid: 'carol' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const detail = await store.detail(owner.uid, teamId), joined = detail.members.find(member => member.uid !== owner.uid);
  assert.equal(detail.team.memberCount, 2); assert.equal(detail.invites[0].uses, 1);
  assert.equal((await join(code, { uid: joined.uid })).alreadyMember, true);
  assert.equal((await store.detail(owner.uid, teamId)).invites[0].uses, 1);
});
test('T1: expired and revoked invitations cannot create membership', options, async () => {
  await create(); const { code } = await invite(); now += 3600001;
  await assert.rejects(join(code), { code: 'INVITE_UNAVAILABLE' });
  now -= 3600001; const detail = await store.detail(owner.uid, teamId);
  await store.execute(owner, { action: 'revokeInvite', teamId, inviteId: detail.invites[0].id });
  await assert.rejects(join(code), { code: 'INVITE_UNAVAILABLE' });
  assert.equal((await store.list(alice.uid)).teams.length, 0);
});
test('T1: removal denies the very next SDK read, rejoin increments the durable epoch', options, async () => {
  await create(); const { code } = await invite(); await join(code, alice, 'join-req-01');
  const channel = db.doc(`teams/${teamId}/conversations/member-removal`);
  const pending = db.doc(`teams/${teamId}/channelApplications/waiting-on-invite`);
  const signal = doc(client(alice.uid), `teams/${teamId}/signals/membership`);
  const initialStamp = (await assertSucceeds(getDoc(signal))).get('updatedAt');
  const revision = `${initialStamp.seconds}:${initialStamp.nanoseconds}`;
  assert.equal((await store.detail(owner.uid, teamId)).rosterRevision, revision);
  await channel.set({ kind: 'channel', memberUids: [owner.uid, alice.uid], participants: ['user:owner', 'user:alice'],
    channelMemberGenerations: { 'user:owner': 1, 'user:alice': 1 }, channelGrants: { 'user:alice': { generation: 1, duties: ['managePosting'], delegate: false } },
    posting: { mode: 'posts', senders: 'selected', selected: ['user:owner', 'user:alice'], replies: 'none' } });
  await pending.set({ uid: alice.uid, generation: 1, status: 'pending' });
  await assertSucceeds(getDoc(doc(client(alice.uid), `teams/${teamId}`)));
  await assertSucceeds(getDoc(doc(client(alice.uid), channel.path)));
  await store.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 });
  assert.notEqual((await store.detail(owner.uid, teamId)).rosterRevision, revision);
  await assertFails(getDoc(signal));
  await assertFails(getDoc(doc(client(alice.uid), channel.path)));
  await assert.rejects(join(code), { code: 'TEAM_MEMBERSHIP_CLEANUP_PENDING' });
  assert.deepEqual(await cleanTeamMembershipPage(db, teamId, alice.uid, 1, 0), { pending: false });
  assert.equal((await pending.get()).exists, false);
  assert.deepEqual((await channel.get()).data(), {
    kind: 'channel', memberUids: [owner.uid], participants: ['user:owner'], channelMemberGenerations: { 'user:owner': 1 }, channelGrants: {},
    posting: { mode: 'posts', senders: 'selected', selected: ['user:owner'], replies: 'none' },
  });
  await assertFails(getDoc(doc(client(alice.uid), `teams/${teamId}`)));
  await assertFails(getDocs(collection(client(alice.uid), `teams/${teamId}/members`)));
  await assert.rejects(store.detail(alice.uid, teamId), { code: 'MEMBERSHIP_REQUIRED' });
  assert.deepEqual((await store.list(alice.uid)).teams, []);
  await assert.rejects(join(code, alice, 'join-req-01'), { code: 'STALE_MEMBERSHIP' });
  assert.equal((await join(code)).generation, 2);
  await assert.rejects(join(code, alice, 'join-req-01'), { code: 'STALE_MEMBERSHIP' });
  assert.equal((await db.doc(`teams/${teamId}/membershipEpochs/alice`).get()).data().generation, 2);
  await assertSucceeds(getDoc(doc(client(alice.uid), `teams/${teamId}`)));
  await assertFails(getDoc(doc(client(alice.uid), channel.path)));
  await assert.rejects(store.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 }), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(store.execute(owner, { action: 'role', teamId, uid: alice.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 0 }), { code: 'STALE_MEMBERSHIP' });
});
test('T1: role hierarchy prevents escalation and protects the owner', options, async () => {
  await create(); const { code } = await invite(); await join(code);
  await assert.rejects(invite({ requestId: 'request02' }, alice), { code: 'ROLE_REQUIRED' });
  await store.execute(owner, { action: 'role', teamId, uid: alice.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 0 });
  assert.equal((await store.list(alice.uid)).teams[0].role, 'admin');
  const ownerInvite = await invite({ role: 'admin', requestId: 'owner-invite' });
  assert.equal((await store.detail(owner.uid, teamId)).invites.some(link => link.code === ownerInvite.code), true);
  assert.deepEqual((await store.detail(alice.uid, teamId)).invites.map(link => link.code), [code]);
  await assert.rejects(invite({ role: 'admin' }, alice), { code: 'ROLE_REQUIRED' });
  await assert.rejects(store.execute(alice, { action: 'role', teamId, uid: alice.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 1 }), { code: 'ROLE_REQUIRED' });
  await assert.rejects(store.execute(alice, { action: 'remove', teamId, uid: owner.uid, generation: 1 }), { code: 'ROLE_REQUIRED' });
  await assert.rejects(store.execute(owner, { action: 'leave', teamId, generation: 1 }), { code: 'OWNER_CANNOT_LEAVE' });
  await assert.rejects(store.execute(alice, { action: 'delete', teamId }), { code: 'OWNER_REQUIRED' });
});
test('team invite history pages tied timestamps and validates role and team scope for cursors', options, async () => {
  await create();
  const { code } = await invite();
  await join(code);
  const role = (duties, expectedDutyRevision) => store.execute(owner,
    { action: 'role', teamId, uid: alice.uid, generation: 1, role: 'admin', duties, expectedDutyRevision });
  await role(['manageInvites'], 0);

  const ids = Array.from({ length: 53 }, (_, row) => (53 - row).toString(16).padStart(64, '0'));
  const adminId = 'a'.repeat(64), foreignId = 'f'.repeat(64);
  const records = db.doc(`teams/${teamId}`).collection('invites');
  const link = { name: 'Seeded invite', code: 'a'.repeat(32), createdAt: new Date(now + 1),
    expiresAt: new Date(now + 3_600_000), maxUses: 10, uses: 0, revoked: false };
  const fixture = db.batch();
  for (const id of ids) fixture.set(records.doc(id), { ...link, role: 'member' });
  fixture.set(records.doc(adminId), { ...link, role: 'admin' });
  fixture.set(db.doc(`teams/another-team/invites/${foreignId}`), { ...link, role: 'member' });
  await fixture.commit();

  const first = await store.detail(alice.uid, teamId);
  assert.deepEqual(first.invites.map(invite => invite.id), ids.slice(0, 50));
  assert.equal(first.nextInviteId, ids[49]);
  const fullAccess = await store.detail(owner.uid, teamId);
  assert.equal(fullAccess.invites[0].id, adminId);
  assert.equal(fullAccess.nextInviteId, ids[48]);

  const handler = createTeamsHandler({ store, verifyToken: async uid => ({ uid }) });
  const next = afterInviteId => handler(new Request('https://fixture.invalid/v1/teams', {
    method: 'POST', headers: { Authorization: `Bearer ${alice.uid}` },
    body: JSON.stringify({ action: 'listInvites', teamId, afterInviteId }),
  }));
  for (const invalid of [adminId, foreignId]) {
    const blocked = await next(invalid);
    assert.equal(blocked.status, 404);
    assert.deepEqual(await blocked.json(), { error: { code: 'INVITE_UNAVAILABLE' } });
  }
  await store.execute(alice, { action: 'revokeInvite', teamId, inviteId: first.nextInviteId });
  const response = await next(first.nextInviteId);
  assert.equal(response.status, 200);
  const last = await response.json();
  assert.equal(Object.hasOwn(last, 'nextInviteId'), false);
  assert.deepEqual(last.invites.slice(0, -1).map(invite => invite.id), ids.slice(50));
  assert.equal(last.invites.at(-1).code, code);

  await role([], 1);
  const denied = await next(first.nextInviteId);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: { code: 'ROLE_REQUIRED' } });
});
test('M3-3: the owner hands the team to a current member and stays as an admin; only an owner can, and asking again changes nothing', options, async () => {
  const bob = { uid: 'bob', name: 'Bob' }, roles = async () => Object.fromEntries((await store.detail(owner.uid, teamId)).members.map(member => [member.uid, member.role]));
  await create(); const { code } = await invite(); await join(code); await join(code, bob);
  await assert.rejects(store.execute(alice, { action: 'handOver', requestId: 'transfer_164', expectedDutyRevision: 0, teamId, uid: bob.uid, generation: 1 }), { code: 'OWNER_REQUIRED' });
  await assert.rejects(store.execute(owner, { action: 'handOver', requestId: 'transfer_165', expectedDutyRevision: 0, teamId, uid: owner.uid, generation: 1 }), { code: 'ROLE_REQUIRED' });
  await assert.rejects(store.execute(owner, { action: 'handOver', requestId: 'transfer_166', expectedDutyRevision: 0, teamId, uid: alice.uid, generation: 2 }), { code: 'STALE_MEMBERSHIP' });
  await assert.rejects(store.execute(owner, { action: 'handOver', requestId: 'transfer_167', expectedDutyRevision: 0, teamId, uid: 'stranger', generation: 1 }), { code: 'STALE_MEMBERSHIP' });
  assert.deepEqual(await roles(), { owner: 'owner', alice: 'member', bob: 'member' });
  assert.deepEqual(await store.execute(owner, { action: 'handOver', requestId: 'transfer_169', expectedDutyRevision: 0, teamId, uid: alice.uid, generation: 1 }), { ok: true });
  assert.deepEqual(await roles(), { owner: 'admin', alice: 'owner', bob: 'member' });
  assert.deepEqual([(await store.list(alice.uid)).teams[0].role, (await store.list(owner.uid)).teams[0].role], ['owner', 'admin'], 'each person’s own list agrees');
  // Its answer was lost: the earlier owner asks again and nothing moves; nobody takes the team back that way.
  assert.deepEqual(await store.execute(owner, { action: 'handOver', requestId: 'transfer_169', expectedDutyRevision: 0, teamId, uid: alice.uid, generation: 1 }), { ok: true });
  await assert.rejects(store.execute(owner, { action: 'handOver', requestId: 'transfer_174', expectedDutyRevision: 0, teamId, uid: bob.uid, generation: 1 }), { code: 'OWNER_REQUIRED' });
  assert.deepEqual(await roles(), { owner: 'admin', alice: 'owner', bob: 'member' });
  // The new owner has the owner's rights and duties, and the earlier one an admin's.
  await assert.rejects(store.execute(owner, { action: 'delete', teamId }), { code: 'OWNER_REQUIRED' });
  await assert.rejects(store.execute(alice, { action: 'leave', teamId, generation: 1 }), { code: 'OWNER_CANNOT_LEAVE' });
  await store.execute(alice, { action: 'role', teamId, uid: bob.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 0 });
  await store.execute(owner, { action: 'leave', teamId, generation: 1 });
  assert.deepEqual(await store.execute(alice, { action: 'handOver', requestId: 'transfer_182', expectedDutyRevision: 1, teamId, uid: bob.uid, generation: 1 }), { ok: true });
  assert.deepEqual(Object.fromEntries((await store.detail(bob.uid, teamId)).members.map(member => [member.uid, member.role])), { alice: 'admin', bob: 'owner' });
});
test('ownership retries cannot replay a transfer after the recipient hands it back', options, async () => {
  await create(); const { code } = await invite(); await join(code);
  const first = { action: 'handOver', requestId: 'transfer_first', teamId, uid: alice.uid, generation: 1, expectedDutyRevision: 0 };
  await store.execute(owner, first);
  await store.execute(alice, { ...first, requestId: 'transfer_return', uid: owner.uid, expectedDutyRevision: 1 });
  await store.execute(owner, first);
  await assert.rejects(store.execute(owner, { ...first, requestId: 'transfer_stale' }), { code: 'DUTIES_CHANGED' });
  assert.equal((await store.detail(owner.uid, teamId)).members.find(m => m.uid === owner.uid).role, 'owner');
});
test('T1: leave preserves the epoch, and stale leave cannot remove a rejoin', options, async () => {
  await create(); const { code } = await invite(); await join(code);
  await store.execute(alice, { action: 'leave', teamId, generation: 1 });
  assert.equal((await join(code)).generation, 2);
  await assert.rejects(store.execute(alice, { action: 'leave', teamId, generation: 1 }), { code: 'STALE_MEMBERSHIP' });
});

test('team membership cleanup advances in bounded pages and ignores re-delivered work', options, async () => {
  await create();
  const { code } = await invite();
  await join(code);
  const root = db.doc(`teams/${teamId}`), job = root.collection('membershipCleanups').doc(alice.uid);
  const batch = db.batch();
  const room = { kind: 'channel', memberUids: [owner.uid, alice.uid],
    participants: ['user:owner', 'user:alice'], channelMemberGenerations: { 'user:owner': 1, 'user:alice': 3 } };
  for (let index = 0; index < 35; index++) {
    batch.set(root.collection('conversations').doc(`room-${String(index).padStart(3, '0')}`), room);
    batch.set(root.collection('channelApplications').doc(`app-${index}`), { uid: alice.uid, generation: 1, status: 'pending' });
  }
  await batch.commit();
  await store.execute(alice, { action: 'leave', teamId, generation: 1 });
  assert.equal((await job.get()).get('page'), 0);
  const residual = root.collection('conversations').where('memberUids', 'array-contains', alice.uid);
  assert.equal((await residual.get()).size, 35);
  assert.deepEqual(await cleanTeamMembershipPage(db, teamId, alice.uid, 1, 0), { pending: true });
  assert.equal((await residual.get()).size, 3);
  assert.equal(await cleanTeamMembershipPage(db, teamId, alice.uid, 1, 0), undefined);
  await assert.rejects(join(code), { code: 'TEAM_MEMBERSHIP_CLEANUP_PENDING' });
  // The continuation event never arrives. The scheduled worker sees the persisted page independently.
  assert.deepEqual(await reconcileTeamMembershipCleanups(db, 1), { attempted: 1, failed: 0 });
  assert.deepEqual(await reconcileTeamMembershipCleanups(db, 1), { attempted: 0, failed: 0 });
  assert.equal((await residual.get()).size, 0);
  assert.equal((await root.collection('channelApplications').get()).size, 0);
  assert.equal((await root.collection('conversations').doc('room-000').collection('channelEpochs').doc(alice.uid).get()).get('generation'), 4);
  assert.equal((await join(code)).generation, 2);
  assert.equal(await cleanTeamMembershipPage(db, teamId, alice.uid, 1, 1), undefined);
});

test('team invite updates publish an invitation revision and two-step join is tied to the expected team', options, async () => {
  await create();
  const initial = await store.detail(owner.uid, teamId);
  const { code } = await invite();
  const first = await store.detail(owner.uid, teamId);
  assert.notEqual(first.inviteRevision, initial.inviteRevision);
  await assert.rejects(store.execute(alice, { action: 'join', code, requestId: 'continue-team', expectedTeamId: 'unrelated-team' }),
    { code: 'INVITE_UNAVAILABLE' });
  await store.execute(alice, { action: 'join', code, requestId: 'continue-team', expectedTeamId: teamId });
  const second = await store.detail(owner.uid, teamId);
  assert.notEqual(second.inviteRevision, first.inviteRevision);
  await store.execute(owner, { action: 'revokeInvite', teamId, inviteId: first.invites[0].id });
  assert.notEqual((await store.detail(owner.uid, teamId)).inviteRevision, second.inviteRevision);
});
test('T1: team deletion atomically removes all indexes and blocks old invites and nested reads', options, async () => {
  await create(); const { code } = await invite(); await join(code);
  await db.doc(`teams/${teamId}/conversations/old-chat`).set({ memberUids: ['alice'] });
  await store.execute(owner, { action: 'delete', teamId });
  assert.deepEqual((await store.list(owner.uid)).teams, []);
  assert.deepEqual((await store.list(alice.uid)).teams, []);
  await assert.rejects(join(code), { code: 'INVITE_UNAVAILABLE' });
  await assertFails(getDoc(doc(client('alice'), `teams/${teamId}/conversations/old-chat`)));
  assert.equal((await db.doc(`teams/${teamId}/membershipEpochs/alice`).get()).data().generation, 1);
});
test('T1: invite creation retries return the same link, with conflicts rejected', options, async () => {
  await create(); const first = await invite(); assert.deepEqual(await invite(), first);
  assert.equal((await store.detail(owner.uid, teamId)).invites.length, 1);
  await assert.rejects(invite({ maxUses: 11 }), { code: 'REQUEST_ID_CONFLICT' });
});
test('T1: a concurrent delete and join cannot leave active members or stale team indexes', options, async () => {
  await create(); const { code } = await invite();
  const [deleted] = await Promise.allSettled([store.execute(owner, { action: 'delete', teamId }), join(code)]);
  assert.equal(deleted.status, 'fulfilled');
  assert.equal((await db.doc(`teams/${teamId}`).get()).data().state, 'deleted');
  assert.deepEqual((await store.list(owner.uid)).teams, []);
  assert.deepEqual((await store.list(alice.uid)).teams, []);
  assert.equal((await db.collection(`teams/${teamId}/members`).get()).size, 0);
  await assert.rejects(join(code), { code: 'INVITE_UNAVAILABLE' });
});
test('T1: clients cannot forge membership, epochs, invites, indexes or team state', options, async () => {
  await create();
  for (const path of [`teams/${teamId}`, `teams/${teamId}/members/alice`, `teams/${teamId}/membershipEpochs/alice`,
    `teams/${teamId}/invites/forged`, `users/alice/teams/${teamId}`, 'teamInvites/forged']) {
    await assertFails(setDoc(doc(client('owner'), path), { role: 'owner', generation: 1, state: 'active' }));
  }
  await assertFails(getDoc(doc(client('owner'), `teams/${teamId}/membershipEpochs/alice`)));
  await assertFails(getDoc(doc(client('owner'), `teams/${teamId}/invites/forged`)));
});
test('T1: HTTP authentication, strict inputs, CORS and custom-token UID are enforced', options, async () => {
  const tokens = [];
  const handle = createTeamsHandler({ store, origins: ['https://lingxios.net'],
    verifyToken: async token => { if (token !== 'valid') throw new Error(); return owner; },
    createCustomToken: async uid => { tokens.push(uid); return 'synthetic-token'; } });
  const request = (body, { token = 'valid', origin = 'https://lingxios.net', path = '/v1/teams' } = {}) => handle(new Request(`https://test.invalid${path}`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: origin }, body: JSON.stringify(body) }));
  assert.equal((await request({}, { token: 'bad' })).status, 401);
  assert.equal((await request({}, { origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await request({ action: 'join', code: 'a'.repeat(32), uid: 'owner' })).status, 400);
  assert.equal((await request({ uid: 'other' }, { path: '/v1/teams/session' })).status, 400);
  const session = await request({}, { path: '/v1/teams/session' });
  assert.equal(session.status, 200); assert.deepEqual(await session.json(), { uid: 'owner', customToken: 'synthetic-token' });
  assert.deepEqual(tokens, ['owner']); assert.equal(session.headers.get('Cache-Control'), 'no-store');
  assert.equal((await request({ action: 'create', teamId, name: 'Fixture team' })).status, 200);
  assert.equal((await handle(new Request(`https://test.invalid/v1/teams/${teamId}`, { headers: { Authorization: 'Bearer valid' } }))).status, 200);
});

test('team profiles are private, versioned, and shared with every current member', options, async () => {
  const admin = { uid: 'admin' };
  await create();
  const { code } = await invite();
  await join(code, alice);
  await join(code, admin);
  await store.execute(owner, { action: 'role', teamId, uid: admin.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 0 });
  assert.deepEqual((await store.detail(alice.uid, teamId)).profile, { avatar: null, description: '', version: 0 });
  const handle = createTeamsHandler({ store, verifyToken: async uid => ({ uid }) });
  const path = `/v1/teams/${teamId}/profile`;
  const request = (actor, version, changes, extra = {}) => handle(new Request(`https://test.invalid${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${actor.uid}` },
    body: JSON.stringify({ action: 'updateProfile', teamId, generation: 1, version, changes, ...extra }),
  }));
  assert.equal((await request(alice, 0, { name: 'Forbidden' })).status, 403);
  assert.equal((await request({ uid: 'outsider' }, 0, { description: 'Forbidden' })).status, 403);
  assert.equal((await request(owner, 0, { name: 'Wrong team' }, { teamId: 'other-team' })).status, 400);
  assert.equal((await request(owner, 0, { description: 'Oversized'.repeat(12000) })).status, 413);
  assert.equal((await request(owner, 0, { avatar: 'dGV4dA==' })).status, 400);
  const concurrent = await Promise.all([request(owner, 0, { name: 'New name' }), request(admin, 0, { description: 'New description' })]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
  const conflict = concurrent.find(response => response.status === 409);
  assert.equal((await conflict.json()).error.code, 'TEAM_PROFILE_CHANGED');

  // An actual 96 × 96 PNG.
  const avatar = 'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAAMklEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgBcDbGAAAVwixpAAAAAASUVORK5CYII=';
  const update = { name: ' Studio ', description: ' Shared workshop ', avatar };
  assert.equal((await request(admin, 1, update)).status, 200);
  assert.equal((await request(admin, 1, update)).status, 200, 'a lost success response can be retried');
  assert.deepEqual((await store.detail(alice.uid, teamId)).profile, { avatar, description: 'Shared workshop', version: 2 });
  assert.equal((await store.list(alice.uid)).teams[0].name, 'Studio');
  const index = await getDoc(doc(client(alice.uid), `users/${alice.uid}/teams/${teamId}`));
  assert.equal(index.data().profileVersion, 2, 'existing team index listeners receive a change');
  await assertFails(getDoc(doc(client(alice.uid), `teams/${teamId}/profile/current`)));
  await create(); // The idempotent initial name is still recognized after rename.
  assert.equal((await request(owner, 2, { avatar: null, description: '' })).status, 200);
  assert.deepEqual((await store.detail(alice.uid, teamId)).profile, { avatar: null, description: '', version: 3 });
  await store.execute(owner, { action: 'remove', teamId, uid: alice.uid, generation: 1 });
  await assert.rejects(store.detail(alice.uid, teamId), { code: 'MEMBERSHIP_REQUIRED' });
  await store.execute(owner, { action: 'delete', teamId });
  assert.equal((await db.doc(`teams/${teamId}/profile/current`).get()).exists, false);
});

test('team removal requires every published Bot to be paused or handed over, including offline and restricted Bots', options, async () => {
  const admin = { uid: 'admin' }, bob = { uid: 'bob' };
  await create();
  const { code } = await invite();
  await join(code, alice);
  await join(code, admin);
  await join(code, bob);
  await store.execute(owner, { action: 'role', teamId, uid: admin.uid, generation: 1, role: 'admin',
    duties: ['manageInvites', 'manageMembers', 'editProfile', 'assignChannelDuties'], expectedDutyRevision: 0 });
  const target = { teamId, uid: alice.uid, generation: 1 };
  const stop = (botId, revision, actor = admin) => store.execute(actor, { action: 'pauseRemovalBot', ...target, actorGeneration: 1, botId, revision });
  const blockers = () => store.execute(admin, { action: 'removalBlockers', ...target });
  const remove = () => store.execute(admin, { action: 'remove', ...target });
  assert.deepEqual(await blockers(), { blockingBots: [] });
  const teamRef = db.doc(`teams/${teamId}`);
  const privateBot = teamRef.collection('sharedBots').doc('private-bot');
  const otherBot = teamRef.collection('sharedBots').doc('second-bot');
  const identity = { maintainer: { uid: alice.uid, generation: 1 }, state: 'published', revision: 1, usePolicy: { mode: 'listed', members: [] } };
  await privateBot.set({ name: 'Private Bot', identity, transfer: { transferId: 'first-transfer' } });
  await teamRef.collection('transfers').doc('first-transfer').set({ state: 'offered' });
  const transferPart = privateBot.collection('transferParts').doc('0');
  const expiresAt = now + 60_000;
  await transferPart.set({ transferId: 'first-transfer', index: 0, expiresAt: new Date(expiresAt), data: 'package part' });
  await otherBot.set({ name: 'Second Bot', identity });
  await teamRef.collection('sharedBots').doc('previous-membership').set({ name: 'Old Bot', identity: { ...identity, maintainer: { uid: alice.uid, generation: 0 } } });

  assert.deepEqual((await blockers()).blockingBots, [
    { id: privateBot.id, name: 'Private Bot', revision: 1 }, { id: otherBot.id, name: 'Second Bot', revision: 1 },
  ]);
  await assert.rejects(remove(), { code: 'TEAM_MEMBER_HAS_BOTS' });
  await assert.rejects(store.execute(alice, { action: 'leave', teamId, generation: 1 }), { code: 'TEAM_MEMBER_HAS_BOTS' });
  await assert.rejects(stop(privateBot.id, 1, bob), { code: 'ROLE_REQUIRED' });
  await assert.rejects(store.execute(admin, { action: 'pauseRemovalBot', ...target, uid: owner.uid,
    actorGeneration: 1, botId: privateBot.id, revision: 1 }), { code: 'ROLE_REQUIRED' });
  await assert.rejects(stop(privateBot.id, 2), { code: 'BOT_REVISION_CONFLICT' });
  await stop(privateBot.id, 1);
  await stop(privateBot.id, 1);
  assert.equal((await privateBot.get()).data().identity.state, 'paused');
  assert.equal((await teamRef.collection('transfers').doc('first-transfer').get()).data().state, 'cancelled');
  assert.equal((await privateBot.get()).get('transfer'), undefined);
  assert.equal((await transferPart.get()).get('expiresAt').toMillis(), expiresAt, 'unlinked upload slots retain their TTL');
  // A re-publish during removal makes the old confirmation insufficient.
  await privateBot.update({ 'identity.state': 'published', 'identity.revision': 3 });
  await assert.rejects(remove(), { code: 'TEAM_MEMBER_HAS_BOTS' });
  await stop(privateBot.id, 3);
  assert.equal((await blockers()).blockingBots.length, 1);
  await otherBot.update({ 'identity.maintainer': { uid: bob.uid, generation: 1 }, 'identity.revision': 2 });
  await assert.rejects(stop(otherBot.id, 1), { code: 'BOT_REVISION_CONFLICT' });
  assert.deepEqual(await blockers(), { blockingBots: [] });
  assert.deepEqual(await remove(), { ok: true });
  assert.equal((await otherBot.get()).data().identity.state, 'published');
  assert.equal((await store.detail(admin.uid, teamId)).members.some(member => member.uid === alice.uid), false);
});

test('team settings profile duty grants and revokes independently through HTTP', options, async () => {
  await create();
  await join((await invite()).code);
  const handler = createTeamsHandler({ store, verifyToken: async token => token === owner.uid ? owner : alice });
  const post = (actor, input, path = '') => handler(new Request(`https://example.test/v1/teams${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${actor.uid}` }, body: JSON.stringify(input),
  }));
  const role = (duties, expectedDutyRevision) => post(owner,
    { action: 'role', teamId, uid: alice.uid, generation: 1, role: 'admin', duties, expectedDutyRevision });
  const edit = (version, description) => post(alice, {
    action: 'updateProfile', generation: 1, teamId, version, changes: { description },
  }, `/${teamId}/profile`);
  assert.equal((await role(['editProfile'], 0)).status, 200);
  assert.equal((await edit(0, 'New introduction')).status, 200);
  assert.equal((await store.detail(owner.uid, teamId)).profile.description, 'New introduction');
  assert.equal((await post(alice, { action: 'invite', teamId, name: 'Independent duty', role: 'member',
    requestId: 'limited-admin', ttlSeconds: 3600, maxUses: 1 })).status, 403);
  assert.equal((await role([], 1)).status, 200);
  const stale = await role(['editProfile', 'manageInvites'], 1);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'DUTIES_CHANGED');
  assert.equal((await edit(1, 'Stale view')).status, 403);
  assert.equal((await store.detail(owner.uid, teamId)).profile.description, 'New introduction');
});

const presenceQuery = (db, ids) => query(collection(db, 'teams', teamId, 'memberPresence'),
  where(documentId(), 'in', ids), limit(ids.length));

test('presence projects only state transitions, limits renewals and revokes access', options, async () => {
  await create();
  await join((await invite()).code);
  const handler = createTeamsHandler({ presenceOnly: true, store, verifyToken: async () => alice });
  const post = body => handler(new Request('https://example.test/v1/teams/presence', {
    method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify(body)
  }));
  assert.equal((await post({ uid: owner.uid })).status, 400);
  assert.equal((await post({ teamId, generation: 1 })).status, 400);
  assert.equal((await post({})).status, 200);
  const ref = db.doc(`teams/${teamId}/memberPresence/alice`);
  const initial = await ref.get();
  assert.deepEqual(initial.data(), { online: true });
  now += 10000;
  await new TeamsStore(db, () => now).heartbeat(alice.uid, {});
  assert.ok(initial.updateTime.isEqual((await ref.get()).updateTime));
  now += 20000;
  await store.heartbeat(alice.uid, {});
  assert.ok(initial.updateTime.isEqual((await ref.get()).updateTime));
  for (let i = 0; i < 7; i++) assert.equal((await post({})).status, 200);
  assert.equal((await post({})).status, 429);
  const viewer = client(owner.uid), participant = client(alice.uid);
  assert.equal((await getDocs(presenceQuery(viewer, ['alice']))).size, 1);
  await assertFails(getDocs(presenceQuery(client('outsider'), ['alice'])));
  await assertFails(getDocs(collection(viewer, 'teams', teamId, 'memberPresence')));
  await assertFails(getDoc(doc(viewer, 'teamPresence/alice')));
  await assertFails(setDoc(doc(participant, ref.path), { online: false }));
  await store.execute(alice, { action: 'leave', teamId, generation: 1 });
  assert.equal((await ref.get()).exists, false);
  await assertFails(getDocs(presenceQuery(participant, [owner.uid])));
  now += 30000;
  await store.heartbeat(alice.uid, {});
  assert.equal((await ref.get()).exists, false);
});

test('presence read counts on a 200-member team, initial load and one change', options, async () => {
  await create();
  const batch = db.batch();
  const ids = Array.from({ length: 200 }, (_, i) => i ? 'member' + i : owner.uid);
  let online = true;
  for (const id of ids) {
    if (id !== owner.uid) batch.set(db.doc(`teams/${teamId}/members/${id}`), { generation: 1, role: 'member' });
    batch.set(db.doc(`teams/${teamId}/memberPresence/${id}`), { online });
  }
  await batch.commit();
  const viewer = client(owner.uid);
  for (const size of [2, 20, 200]) {
    const stops = [];
    let initial = 0, changed = 0;
    const delta = Promise.withResolvers();
    try {
      const ready = [];
      for (let i = 0; i < size; i += 30) {
        const q = presenceQuery(viewer, ids.slice(i, Math.min(i + 30, size)));
        ready.push(new Promise((resolve, reject) => {
          let first = true;
          stops.push(onSnapshot(q, { includeMetadataChanges: true }, page => {
            if (page.metadata.fromCache || page.metadata.hasPendingWrites) return;
            if (first) { initial += page.size; first = false; resolve(); }
            else if (page.docChanges().length) { changed += page.docChanges().length; delta.resolve(); }
          }, reject));
        }));
      }
      await Promise.all(ready);
      assert.equal(initial, size);
      await db.doc(`teams/${teamId}/memberPresence/${owner.uid}`).update({ online: !online });
      online = !online;
      await delta.promise;
      assert.equal(changed, 1);
      console.log({ size, initial, changed, queries: stops.length });
    } finally { for (const stop of stops) stop(); }
  }
});

test('steady renewals cost one read and one write regardless of team count', options, async () => {
  let reads = 0, writes = 0;
  const counted = new TeamsStore({
    collection: path => db.collection(path), doc: path => db.doc(path),
    runTransaction: run => db.runTransaction(tx => run({
      get: async ref => { const page = await tx.get(ref); reads += page.size ?? 1; return page; },
      set: (ref, data) => { writes++; tx.set(ref, data); },
    })),
  }, () => now);
  for (let teams = 1; teams <= 3; teams++) {
    const id = 'cost-team-' + teams;
    await store.execute(owner, { action: 'create', teamId: id, name: id });
    now += 30000;
    reads = writes = 0;
    await counted.heartbeat(owner.uid, {});
    assert.deepEqual([reads, writes], teams === 1 ? [2, 2] : [1, 1]);
    assert.deepEqual((await db.doc('teams/' + id + '/memberPresence/owner').get()).data(), { online: true });
    console.log({ teams, reads, writes });
    reads = writes = 0;
    await counted.heartbeat(owner.uid, {});
    assert.deepEqual([reads, writes], [1, 0]);
  }
  await store.execute(owner, { action: 'delete', teamId: 'cost-team-2' });
  now += 30000;
  await store.heartbeat(owner.uid, {});
  assert.equal((await db.doc('teams/cost-team-2/memberPresence/owner').get()).exists, false);
});

test('200 steady heartbeats cause no roster changes, expiry and reconnect publish exactly once', options, async () => {
  await create();
  const ids = Array.from({ length: 200 }, (_, i) => i ? 'member' + i : owner.uid);
  const team = db.doc('teams/' + teamId);
  const batch = db.batch();
  for (const id of ids.slice(1)) {
    batch.create(team.collection('members').doc(id), { generation: 1, role: 'member' });
    batch.create(db.doc('users/' + id + '/teams/' + teamId), { generation: 1 });
  }
  batch.update(team, { memberCount: ids.length });
  await batch.commit();
  const beat = async list => {
    for (let i = 0; i < list.length; i += 10)
      await Promise.all(list.slice(i, i + 10).map(id => store.heartbeat(id, {})));
  };
  await beat(ids);
  const publicDocs = team.collection('memberPresence');
  const original = await publicDocs.get();
  assert.equal(original.size, 200);
  const viewer = client(owner.uid), stops = [], changes = [];
  let signal = Promise.withResolvers();
  try {
    const ready = [];
    for (let i = 0; i < ids.length; i += 30) {
      const chunk = ids.slice(i, i + 30);
      ready.push(new Promise((resolve, reject) => {
        let first = true;
        stops.push(onSnapshot(presenceQuery(viewer, chunk), { includeMetadataChanges: true }, page => {
          if (page.metadata.fromCache || page.metadata.hasPendingWrites) return;
          if (first) { first = false; assert.equal(page.size, chunk.length); resolve(); return; }
          for (const change of page.docChanges()) {
            changes.push([change.doc.id, change.doc.get('online')]);
            signal.resolve();
          }
        }, reject));
      }));
    }
    await Promise.all(ready);
    now += 30000;
    await beat(ids);
    const renewed = await publicDocs.get();
    assert.equal(renewed.size, ids.length);
    assert.ok(renewed.docs.every((doc, i) => doc.updateTime.isEqual(original.docs[i].updateTime)));
    assert.deepEqual(changes, []);
    console.log({ subscribers: 1, initial: original.size, renewals: ids.length, publicUpdates: changes.length });
    now += 60000;
    assert.equal(await sweepMemberPresence(db, now), 0, 'renewals superseded the original deadlines');
    await beat(ids.slice(1));
    now += 30000;
    assert.equal(await sweepMemberPresence(db, now), 1);
    await signal.promise;
    assert.deepEqual(changes, [[owner.uid, false]]);
    assert.equal(await sweepMemberPresence(db, now), 0);
    signal = Promise.withResolvers();
    await store.heartbeat(owner.uid, {});
    await signal.promise;
    assert.deepEqual(changes, [[owner.uid, false], [owner.uid, true]]);
  } finally { for (const stop of stops) stop(); }
  now += 90000;
  assert.equal(await sweepMemberPresence(db, now), 200);
  assert.ok((await publicDocs.get()).docs.every(doc => doc.get('online') === false));
  now += 86400000;
  assert.equal(await sweepMemberPresence(db, now), 200);
  assert.equal((await publicDocs.get()).size, 0);
});

test('expiry and retention have independent budgets and continue without duplicate transitions', options, async () => {
  const batch = db.batch();
  for (let i = 0; i < 45; i++) {
    const uid = 'burst-' + i;
    batch.set(db.doc('teamPresence/' + uid), { shard: presenceShard(uid), online: true, renewedAt: now - 100000, dueAt: now - 10000 });
    batch.set(db.doc('users/' + uid + '/teams/' + teamId), { generation: 1 });
    batch.set(db.doc('teams/' + teamId + '/memberPresence/' + uid), { online: true });
    batch.set(db.doc('teamPresence/old-' + i), { shard: presenceShard('old-' + i), online: false, renewedAt: now - 86500000, purgeAt: now - 100000 });
  }
  await batch.commit();
  const reports = [];
  const run = () => sweepMemberPresence(db, now, { maxPages: 1, report: data => reports.push(data) });
  assert.equal(await run(), 40);
  assert.deepEqual(reports[0].expiry, { processed: 20, pages: 1, failedShards: [], probeFailed: false, rechecks: 0, oldestLagMs: 10000, capped: true });
  assert.deepEqual(reports[0].cleanup, { processed: 20, pages: 1, failedShards: [], probeFailed: false, rechecks: 0, oldestLagMs: 100000, capped: true });
  assert.equal(await run(), 40);
  assert.equal(await run(), 10);
  assert.equal(reports[2].expiry.capped, false);
  assert.equal(await run(), 0);
  const roster = await db.collection('teams/' + teamId + '/memberPresence').get();
  assert.equal(roster.size, 45);
  assert.ok(roster.docs.every(doc => doc.get('online') === false));
  assert.equal((await db.collection('teamPresence').get()).size, 45);
});

test('renewal between the shard scan and the commit fences both expiry and purge', options, async () => {
  await create();
  await store.heartbeat(owner.uid, {});
  const gate = db.doc('teamPresence/owner');
  const projected = db.doc('teams/' + teamId + '/memberPresence/owner');
  const racingSweep = async () => {
    let renewals = 0;
    const race = {
      collection: path => db.collection(path),
      runTransaction: async callback => {
        if (renewals++ === 0) await store.heartbeat(owner.uid, {});
        return db.runTransaction(callback);
      },
    };
    assert.equal(await sweepMemberPresence(race, now), 0);
    assert.ok(renewals);
    assert.equal((await gate.get()).get('renewedAt'), now);
    assert.deepEqual((await projected.get()).data(), { online: true });
  };
  now += 91000;
  await racingSweep();
  now += 91000;
  assert.equal(await sweepMemberPresence(db, now), 1);
  assert.deepEqual((await projected.get()).data(), { online: false });
  now += 86400000;
  await racingSweep();
});

test('all shards drain with bounded concurrency and no extra steady version reads', options, async () => {
  const ids = Array.from({ length: 200 }, (_, i) => 'worker' + i);
  const batch = db.batch();
  for (const uid of ids) {
    batch.set(db.doc('teamPresence/' + uid), { shard: presenceShard(uid), online: true, renewedAt: now - 92000, dueAt: now - 2000 });
    batch.set(db.doc('users/' + uid + '/teams/' + teamId), { generation: 1 });
  }
  await batch.commit();
  assert.equal(new Set(ids.map(presenceShard)).size, presenceShardCount);
  let active = 0, peak = 0, rechecks = 0, membershipReads = 0, writes = 0;
  const measured = {
    collection: path => db.collection(path),
    async runTransaction(run) {
      peak = Math.max(peak, ++active);
      try {
        return await db.runTransaction(tx => run({
          get: async query => { const page = await tx.get(query); membershipReads += page.size; return page; },
          getAll: (...refs) => { rechecks += refs.length; return tx.getAll(...refs); },
          update: (...args) => { writes++; tx.update(...args); },
          set: (...args) => { writes++; tx.set(...args); },
        }));
      } finally { active--; }
    },
  };
  const scanned = await sweepMemberPresence(measured, now);
  assert.equal(scanned, 200);
  assert.ok(peak > 1 && peak <= 4);
  assert.deepEqual({ membershipReads, writes, rechecks }, { membershipReads: 200, writes: 400, rechecks: 0 });
  assert.equal((await db.collection('teams/' + teamId + '/memberPresence').where('online', '==', false).get()).size, 200);
  console.log({ scanned, membershipReads, writes, rechecks, peak });
});

test('idle sweeps query each queue once without opening shard transactions', options, async () => {
  let metrics;
  assert.equal(await sweepMemberPresence(db, now, { report: result => { metrics = result; } }), 0);
  assert.equal(metrics.expiry.pages, 1);
  assert.equal(metrics.cleanup.pages, 1);
});

test('two devices renew the same account, only the last expired lease takes the member offline', options, async () => {
  await create();
  const desktop = new TeamsStore(db, () => now);
  const web = new TeamsStore(db, () => now);
  const ref = db.doc('teams/' + teamId + '/memberPresence/owner');
  await desktop.heartbeat(owner.uid, {});
  const first = await ref.get();
  now += 60000;
  await web.heartbeat(owner.uid, {});
  now += 31000;
  assert.equal(await sweepMemberPresence(db, now), 0);
  assert.ok(first.updateTime.isEqual((await ref.get()).updateTime));
  now += 60000;
  assert.equal(await sweepMemberPresence(db, now), 1);
  assert.deepEqual((await ref.get()).data(), { online: false });
  await desktop.heartbeat(owner.uid, {});
  assert.deepEqual((await ref.get()).data(), { online: true });
});

test('exactly 20 due leases avoid eight empty queries and a single renewal only retries its small group', options, async () => {
  for (const race of [false, true]) {
    const batch = db.batch();
    const ids = Array.from({length: 20}, (_, i) => 'dense-' + race + '-' + i);
    for (const uid of ids) {
      batch.set(db.doc('teamPresence/' + uid), { online: true, renewedAt: now - 100000, dueAt: now - 10000, shard: presenceShard(uid) });
      for (let i = 0; i < 20; i++) batch.set(db.doc('users/' + uid + '/teams/denseTeam' + i), { generation: 1 });
    }
    await batch.commit();
    let metrics, membershipReads = 0, rechecks = 0, injected = false;
    const wrapped = {
      collection: name => db.collection(name),
      async runTransaction(run) {
        if (race && !injected) { injected = true; await store.heartbeat(ids[0], {}); }
        return db.runTransaction(tx => run({
          get: async q => { const page = await tx.get(q); membershipReads += page.size; return page; },
          getAll: (...refs) => { rechecks += refs.length; return tx.getAll(...refs); },
          update: (...args) => tx.update(...args), set: (...args) => tx.set(...args),
        }));
      },
    };
    assert.equal(await sweepMemberPresence(wrapped, now, { report: value => { metrics = value; } }), race ? 19 : 20);
    assert.equal(metrics.expiry.pages, 1);
    assert.equal(rechecks, race ? 4 : 0);
    assert.equal(membershipReads, race ? 460 : 400);
    assert.equal((await db.doc('teamPresence/' + ids[0]).get()).get('online'), race);
  }
});

test('a failed probe falls back to shards; one failed shard does not block other shards, cleanup or metrics', options, async () => {
  const batch = db.batch();
  for (let shard = 0; shard < presenceShardCount; shard++) {
    batch.set(db.doc('teamPresence/fault-' + shard), { online: true, dueAt: now - 1, renewedAt: now - 90001, shard });
  }
  batch.set(db.doc('teamPresence/cleanup'), { online: false, renewedAt: now - 86401000, purgeAt: now - 1000, shard: 1 });
  await batch.commit();
  let report;
  const proxy = {
    runTransaction: fn => db.runTransaction(fn),
    collection(name) {
      const collection = db.collection(name);
      if (name !== 'teamPresence') return collection;
      return { where(field, op, value) {
        const scoped = collection.where(field, op, value);
        return { where(time, ...args) {
          if (time === 'dueAt' && (op === 'in' || value === 1)) throw Error('injected failure');
          return scoped.where(time, ...args);
        } };
      } };
    },
  };
  await assert.rejects(sweepMemberPresence(proxy, now, { report: data => { report = data; } }), AggregateError);
  assert.equal(report.expiry.probeFailed, true);
  assert.deepEqual(report.expiry.failedShards, [1]);
  assert.equal(report.expiry.processed, 7);
  assert.equal(report.cleanup.processed, 1);
  assert.equal((await db.doc('teamPresence/cleanup').get()).exists, false);
  assert.equal((await db.doc('teamPresence/fault-1').get()).get('online'), true);
  assert.equal(await sweepMemberPresence(db, now), 1);
  assert.equal(await sweepMemberPresence(db, now), 0);
});

test('two client instances coordinate the next renewal against the committed lease', options, async () => {
  await create();
  const other = new TeamsStore(db, () => now);
  assert.equal((await store.heartbeat(owner.uid, {})).renewAfterMs, 40000);
  now += 15000;
  assert.equal((await other.heartbeat(owner.uid, {})).renewAfterMs, 25000);
  now += 25000;
  await other.heartbeat(owner.uid, {});
  now += 51000;
  assert.equal(await sweepMemberPresence(db, now), 0);
  assert.equal((await db.doc('teams/' + teamId + '/memberPresence/owner').get()).get('online'), true);
  await assertFails(getDoc(doc(client(owner.uid), 'botHostPresence/private')));
});

test('backlogged sweeps expand to disjoint shards and return to idle after repeated waves', options, async () => {
  for (let wave = 0; wave < 3; wave++) {
    const batch = db.batch();
    for (let i = 0; i < 160; i++) {
      batch.set(db.doc('teamPresence/burst-' + i), {
        online: true, shard: i % 8, renewedAt: now - 110000, dueAt: now - 20000,
      });
    }
    await batch.commit();
    let current = 0, peak = 0;
    const proxy = { collection: key => db.collection(key), async runTransaction(job) {
      peak = Math.max(peak, ++current);
      try { return await db.runTransaction(job); } finally { current--; }
    } };
    assert.equal(await sweepMemberPresence(proxy, now), 160);
    assert.ok(peak > 4 && peak <= 8);
    assert.equal(await sweepMemberPresence(proxy, now), 0);
    now += 60000;
  }
});

test('a delayed expiry probe cannot postpone cleanup and overdue work requests retry', options, async context => {
  const fields = [];
  let release, report, wall = now;
  context.mock.method(Date, 'now', () => wall);
  const slow = new Promise(resolve => { release = resolve; });
  const proxy = { collection: () => ({ where: () => ({ where: field => ({ limit: () => ({
    get: async () => { fields.push(field); if (field === 'dueAt') await slow; return { empty: true }; },
  }) }) }) }) };
  const work = sweepMemberPresence(proxy, now, { report: value => { report = value; } });
  assert.deepEqual(fields, ['dueAt', 'purgeAt']);
  await new Promise(setImmediate);
  wall += 51000;
  release();
  await assert.rejects(work, AggregateError);
  assert.equal(report.cleanup.pages, 1);
  assert.equal(report.cleanup.capped, false);
  assert.equal(report.expiry.probeFailed, true);
});

test('indexed presence follows join and removal without per-user expiry queries', options, async () => {
  await create();
  await store.heartbeat(alice.uid, {});
  await join((await invite()).code);
  const lease = db.doc('teamPresence/' + alice.uid);
  assert.deepEqual((await lease.get()).get('teamIds'), [teamId]);
  await store.execute(alice, { action: 'leave', teamId, generation: 1 });
  assert.deepEqual((await lease.get()).get('teamIds'), []);
  now += 91000;
  let reads = 0;
  const proxy = { collection: path => db.collection(path), runTransaction: job => db.runTransaction(tx => job({
    get: query => { reads++; return tx.get(query); },
    update: (...args) => tx.update(...args), set: (...args) => tx.set(...args),
  })) };
  assert.equal(await sweepMemberPresence(proxy,now), 1);
  assert.equal(reads, 0);
  assert.equal((await db.doc('teams/' + teamId + '/memberPresence/alice').get()).exists, false);
});

test('membership repair replaces old, malformed and expired indexes and removes orphan projections', options, async () => {
  await create();
  const gate=db.doc('teamPresence/owner'), obsolete=db.doc('teams/obsolete_team/memberPresence/owner');
  const current=db.doc('teams/'+teamId+'/memberPresence/owner');
  for (const bad of [{teamIds:['obsolete_team']},{indexAt:now,indexVersion:1,teamIds:['bad/path','obsolete_team','obsolete_team']},
    {indexAt:now-310000,indexVersion:1,teamIds:['obsolete_team']}]) {
    await gate.set({...bad,online:true,renewedAt:now-100000,dueAt:now-10000,shard:presenceShard('owner')});
    await current.set({online:true});await obsolete.set({online:true});
    assert.equal(await sweepMemberPresence(db,now),1);
    assert.deepEqual((await gate.get()).get('teamIds'),[teamId]);
    assert.equal((await gate.get()).get('indexVersion'),1);
    assert.equal((await current.get()).get('online'),false);
    assert.equal((await obsolete.get()).exists,false);
  }
  await gate.update({online:true,renewedAt:now-40000,indexAt:now-310000,teamIds:['obsolete_team']});
  await obsolete.set({online:true});
  await store.heartbeat(owner.uid,{});
  assert.equal((await current.get()).get('online'),true);
  assert.equal((await obsolete.get()).exists,false);
});

test('mixed-version membership events repair a fresh lease and late events cannot undo a rejoin', options, async () => {
  await create();
  await store.heartbeat(owner.uid,{});
  const gate = db.doc('teamPresence/owner'), added='team_new_01';
  const member = db.doc('users/owner/teams/'+added), projection=db.doc('teams/'+added+'/memberPresence/owner');
  await member.set({generation:1});
  await reconcilePresenceMembership(db,'owner',added,true,now);
  assert.equal((await projection.get()).get('online'),true);
  await member.delete();
  await reconcilePresenceMembership(db,'owner',added,false,now);
  assert.equal((await projection.get()).exists,false);
  await member.set({generation:2});
  await reconcilePresenceMembership(db,'owner',added,true,now);
  await reconcilePresenceMembership(db,'owner',added,false,now);
  assert.ok((await gate.get()).get('teamIds').includes(added));
  assert.equal((await projection.get()).get('online'),true);
  now+=91000;
  await sweepMemberPresence(db,now);
  assert.equal((await projection.get()).get('online'),false);
});

test('expired unswept leases restore a joined team and verify existing projections on index refresh', options, async () => {
  await create();
  await store.heartbeat(owner.uid,{});
  const gate = db.doc('teamPresence/owner'), added = 'team_new_01';
  now += 91000;
  await db.doc('users/owner/teams/'+added).set({generation:1});
  await reconcilePresenceMembership(db,'owner',added,true,now);
  const projection = db.doc('teams/'+added+'/memberPresence/owner');
  assert.equal((await projection.get()).get('online'),false);
  await Promise.all([store.heartbeat(owner.uid,{}), sweepMemberPresence(db,now)]);
  assert.equal((await projection.get()).get('online'),true);
  await gate.update({indexAt:now-300001});
  await projection.delete();
  now += 40000;
  await store.heartbeat(owner.uid,{});
  assert.equal((await projection.get()).get('online'),true);
});

test('overflow repairs survive retries and protect a rejoined team past the first page',options,async()=>{
  await create();
  await store.heartbeat(owner.uid,{});
  const ids=Array.from({length:222},(_,i)=>'lost_team_'+i);
  const batch=db.batch();
  const ref=i=>db.doc('teams/'+ids[i]+'/memberPresence/owner');
  ids.forEach((_,i)=>batch.set(ref(i),{online:true}));
  batch.update(db.doc('teamPresence/owner'),{teamIds:ids});
  await batch.commit();
  now+=40000;
  await store.heartbeat(owner.uid,{});
  const job=(await db.collection('presenceRepairs').where('uid','==','owner').get()).docs[0];
  assert.equal(job.get('page0').length,200);
  assert.equal(job.get('page1').length,2);
  await db.doc('users/owner/teams/'+ids[220]).set({generation:2});
  await drainPresenceRepair(db,job.ref);
  await drainPresenceRepair(db,job.ref);
  assert.equal((await job.ref.get()).exists,false);
  const docs=await db.getAll(...ids.map((_,i)=>ref(i)));
  assert.deepEqual(docs.filter(d=>d.exists).map(d=>d.ref.path),[ref(220).path]);
});

test('membership churn cannot postpone verification of existing online projections', options, async () => {
  await create();
  await store.heartbeat(owner.uid,{});
  const gate = db.doc('teamPresence/owner');
  const first = db.doc('teams/'+teamId+'/memberPresence/owner');
  const other = db.doc('users/owner/teams/another_team');
  const stamp = (await gate.get()).get('indexAt');
  await first.delete();
  for (let i=1; i<=8; i++) {
    now += 40000;
    if (i%4 === 0) {
      if (i===4) await other.set({generation:1});
      else await other.delete();
      await reconcilePresenceMembership(db,'owner',other.id,i===4,now);
    }
    await store.heartbeat(owner.uid,{});
    if (i<8) assert.equal((await gate.get()).get('indexAt'),stamp);
  }
  assert.equal((await first.get()).get('online'),true);
  assert.deepEqual((await gate.get()).get('teamIds'),[teamId]);
});

test('presence repair resumes at the stored page and drains legacy jobs',options,async()=>{
  const old=db.collection('presenceRepairs').doc(), current=db.collection('presenceRepairs').doc();
  const a=db.doc('teams/legacy/memberPresence/owner'), b=db.doc('teams/later/memberPresence/owner');
  await Promise.all([old.set({uid:'owner',ids:['legacy']}),current.set({uid:'owner',cursor:1,count:2,page1:['later']}),
    a.set({online:true}),b.set({online:true})]);
  for(const job of [old,current])await drainPresenceRepair(db,job);
  assert.ok((await db.getAll(old,current,a,b)).every(d=>!d.exists));
});

test('a heartbeat queued before expiry sees an expired lease when the transaction actually starts',options,async()=>{
  await create();
  await store.heartbeat(owner.uid,{});
  const gate=db.doc('teamPresence/owner'),added='second_team';
  now=(await gate.get()).get('dueAt')-1;
  let resume;
  const blocked=new Promise(resolve=>{resume=resolve;});
  const waiting=new TeamsStore({collection:path=>db.collection(path),doc:path=>db.doc(path),
    runTransaction:async fn=>{await blocked;return db.runTransaction(fn);}},()=>now);
  const renew=waiting.heartbeat(owner.uid,{});
  now+=2;
  await db.doc('users/owner/teams/'+added).set({generation:1});
  await reconcilePresenceMembership(db,owner.uid,added,true,now);
  const projection=db.doc('teams/'+added+'/memberPresence/owner');
  assert.equal((await projection.get()).get('online'),false);
  resume();await renew;
  assert.equal((await projection.get()).get('online'),true);
  assert.equal((await gate.get()).get('renewedAt'),now);
});

test('same ID mixed-version rejoin repairs a missing projection even with reversed events',options,async()=>{
  await create();await store.heartbeat(owner.uid,{});
  const link=db.doc('users/owner/teams/'+teamId),projection=db.doc('teams/'+teamId+'/memberPresence/owner');
  const member=(await link.get()).data();
  await link.delete();await projection.delete();
  await link.set({...member,generation:2});
  await reconcilePresenceMembership(db,owner.uid,teamId,true,now);
  const repaired=await projection.get();
  assert.equal(repaired.get('online'),true);
  await reconcilePresenceMembership(db,owner.uid,teamId,false,now);
  assert.ok((await projection.get()).updateTime.isEqual(repaired.updateTime));
  await link.delete();
  await reconcilePresenceMembership(db,owner.uid,teamId,true,now);
  assert.equal((await projection.get()).exists,false);
});

test('expired unswept leases never appear online at creation or admission',options,async()=>{
  await store.heartbeat(owner.uid,{});await store.heartbeat(alice.uid,{});
  now+=91000;
  await create();
  await join((await invite()).code);
  for(const uid of [owner.uid,alice.uid]){
    const ref=db.doc('teams/'+teamId+'/memberPresence/'+uid);
    assert.equal((await ref.get()).get('online'),false);
    await store.heartbeat(uid,{});
    assert.equal((await ref.get()).get('online'),true);
  }
});

test('expired index events refresh membership once without postponing projection repair',options,async()=>{
  await create();await store.heartbeat(owner.uid,{});
  const gate=db.doc('teamPresence/owner'),stamp=now-310000;
  await gate.update({indexAt:stamp});
  const second=db.doc('users/owner/teams/second_team');
  await second.set({generation:2});
  const old=db.doc('teams/'+teamId+'/memberPresence/owner');
  await old.delete();
  await reconcilePresenceMembership(db,owner.uid,second.id,true,now);
  const first=await gate.get();
  assert.equal(first.get('membershipAt'),now);
  assert.equal(first.get('indexAt'),stamp);
  for(let i=0;i<3;i++)await reconcilePresenceMembership(db,owner.uid,second.id,false,now);
  assert.ok(first.updateTime.isEqual((await gate.get()).updateTime));
  now+=40000;
  await store.heartbeat(owner.uid,{});
  assert.equal((await old.get()).get('online'),true);
});

test('membership repair deduplicates a ten thousand entry corrupt index into bounded pages',options,async()=>{
  await create();
  await store.heartbeat(owner.uid,{});
  const gate=db.doc('teamPresence/owner');
  const ids=Array.from({length:10000},(_,i)=>'lost_'+(i%5000));
  await gate.update({teamIds:[teamId,...ids,'invalid/path']});
  await reconcilePresenceMembership(db,owner.uid,teamId,true,now);
  assert.deepEqual((await gate.get()).get('teamIds'),[teamId]);
  const jobs=await db.collection('presenceRepairs').where('uid','==','owner').get();
  assert.equal(jobs.size,1);
  const job=jobs.docs[0];
  assert.equal(job.get('count'),25);
  const pages=Array.from({length:25},(_,i)=>job.get('page'+i));
  assert.ok(pages.every(page=>page.length<=200));
  assert.deepEqual(pages.flat(),ids.slice(20,5000));
  await reconcilePresenceMembership(db,owner.uid,teamId,true,now);
  assert.equal((await db.collection('presenceRepairs').where('uid','==','owner').get()).size,1);
});
