import assert from 'node:assert/strict';
import test from 'node:test';
import { HostedBotServices, serviceMemberQuotaId } from '../src/hosted-bot-service.mjs';

function listing(count, varied = false) {
  const memberQuota = serviceMemberQuotaId('1970-01-01', 'user');
  const rows = new Map(), pages = [], ids = Array.from({ length: count }, (_, i) => 's_' + i);
  for (const [i, serviceId] of ids.entries()) {
    const path = 'services/' + serviceId;
    rows.set(path, { serviceId, sharedBotId: 'bot', state: 'active', online: true, limits: { userConcurrent: 1 },
      audience: varied && i === 4 ? { mode: 'users', uids: [] } : { mode: 'public' } });
    if (!varied || i !== 5) rows.set(path + '/members/user', { generation: i + 1 });
    if (!varied || i !== 1) rows.set(path + '/sharedBots/bot', { identity: { state: 'published', activeDeploymentId: 'host' },
      quotas: { team: 20, member: 10 } });
    rows.set(path + '/deployments/host', { enabled: true, ready: !varied || i !== 2, onlineUntil: 100 });
    if (varied && i === 3) rows.set(path + '/requestQuotas/' + memberQuota, { used: 10 });
  }
  const doc = path => ({ path, collection: name => ({ doc: id => doc(path + '/' + name + '/' + id) }) });
  const index = { orderBy() { return this; }, startAfter(cursor) { return { ...this, offset: ids.indexOf(cursor.id) + 1 }; },
    limit(size) { return ids.slice(this.offset ?? 0, (this.offset ?? 0) + size).map(id => ({ id })); } };
  const db = { doc, collection: () => index, runTransaction(fn, options) {
    assert.equal(options.readOnly, true);
    const reads = [];
    pages.push(reads);
    return fn({
      get(docs) { assert.ok(Array.isArray(docs)); return { docs, empty: !docs.length, size: docs.length }; },
      getAll(...refs) { reads.push(refs.length); return refs.map(ref => ({ ref, data: () => rows.get(ref.path) })); },
    });
  } };
  return { pages, list: () => new HostedBotServices(db).enteredServices('user', 1) };
}

test('entered services batch Bot, deployment and both quotas in two dependent reads per page', async () => {
  for (const n of [1, 10, 50]) {
    const { list, pages } = listing(n);
    const result = await list();
    assert.equal(result.length, n);
    assert.ok(result.every(row => row.availability === 'available'));
    assert.deepEqual(pages[0], [2 * n, n, 3 * n]);
  }
});

test('entered services keep their order, availability, audience and membership across pages', async () => {
  const { list, pages } = listing(52, true);
  const result = await list();
  assert.equal(result.length, 50);
  assert.deepEqual(result.slice(0, 4).map(row => row.availability), ['available', 'not_ready', 'host_offline', 'user_quota_exhausted']);
  assert.equal(result[4].serviceId, 's_6');
  assert.equal(result.at(-1).serviceId, 's_51');
  assert.deepEqual(pages, [[100, 48, 141], [4, 2, 6]]);
});
