import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, getDocs, collection } from 'firebase/firestore';
import { cleanTeamMembershipPage, createTeamsHandler, reconcileTeamMembershipCleanups, TeamsStore } from '../src/teams.mjs';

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
