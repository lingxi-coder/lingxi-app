import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { FriendsStore } from '../src/friends.mjs';
import { TeamsStore } from '../src/teams.mjs';
import { pairKey } from '../src/invitation-offers.mjs';

for (const route of ['link', 'link with offer', 'accept', 'stale version']) {
  test('invitation transaction shares membership reads for ' + route, async () => {
    const uid = 'alice', tid = 'team_demo', team = 'teams/' + tid;
    const code = 'A'.repeat(32), now = () => 1000, expiresAt = { toMillis: () => 1000000 };
    const invite = createHash('sha256').update(code).digest('hex');
    const rows = new Map([
      [team, { state: 'active', kind: 'ordinary', memberCount: 1 }],
      [team + '/members/owner', { role: 'owner', generation: 1 }],
      ['teamInvites/' + invite, { teamId: tid }],
      [team + '/invites/' + invite, { revoked: false, uses: 0, maxUses: 2, expiresAt, role: 'member' }],
      ['friendships/' + pairKey(uid, 'owner'), { state: 'friends' }],
    ]);
    if (route !== 'link') rows.set('users/alice/teamOffers/' + tid,
      { teamId: tid, expiresAt, role: 'member', fromUid: 'owner', version: 'demo_version' });
    function ref(path) {
      return { path, id: path.split('/').at(-1), get parent() { return ref(path.slice(0, path.lastIndexOf('/'))); },
        collection: key => ref(path + '/' + key), doc: key => ref(path + '/' + key), limit: () => ({ path, size: 0, query: true }) };
    }
    const reads = [];
    function read(doc) {
      if (doc.query) return doc;
      reads.push(doc.path);
      return { id: doc.id, ref: doc, data: () => rows.get(doc.path), get: k => rows.get(doc.path)?.[k], exists: rows.has(doc.path) };
    }
    const tx = { get: read, getAll: (...refs) => refs.map(read), create() {}, update() {}, set() {}, delete() {} };
    const db = { doc: ref, collection: ref, runTransaction: fn => fn(tx) };
    const requestId = 'request_001';
    const join = () => route.startsWith('link')
      ? new TeamsStore(db, now).execute({ uid }, { action: 'join', code, requestId })
      : new FriendsStore(db, now).acceptOffer({ uid }, {
          offerId: tid, requestId, expectedVersion: route === 'stale version' ? 'stale_version' : 'demo_version',
        });
    if (route === 'stale version') await assert.rejects(join(), { code: 'OFFER_UNAVAILABLE' });
    else assert.equal((await join()).generation, 1);
    for (const path of [team, team + '/members/alice']) {
      assert.equal(reads.filter(item => item === path).length, route === 'stale version' ? 0 : 1, path);
    }
  });
}
