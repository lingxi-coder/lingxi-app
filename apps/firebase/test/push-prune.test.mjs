import assert from 'node:assert/strict';
import test from 'node:test';
import { PushStore } from '../src/push.mjs';

function fixture(size, { onScan, conflict } = {}) {
  const devices = new Map(), claims = new Map(), pages = [], attempts = [];
  const doc = path => ({ path, id: path.split('/').at(-1) });
  const expiry = at => ({ toMillis: () => at });
  for (let i = 0; i < size; i++) {
    devices.set(String(i), { registrationHash: 'hash' + i, expiresAt: expiry(10) });
    claims.set('hash' + i, { installationId: String(i) });
  }
  const db = {
    doc, bulkWriter: () => ({ close() {} }),
    collection(name) {
      return {
        where() { return this; },
        select(...fields) { assert.deepEqual(fields, []); this.projected = true; return this; },
        limit(limit) { assert.equal(limit, 100); return this; },
        async get() {
          if (name === 'pushSelfLimits') return { empty: true };
          assert.ok(this.projected);
          const docs = [...devices].filter(([, row]) => row.expiresAt.toMillis() <= 10).slice(0, 100)
            .map(([id]) => ({ ref: doc('pushInstallations/' + id) }));
          pages.push(docs.length);
          if (pages.length === 1) onScan?.(devices, claims, expiry);
          return { docs, empty: !docs.length };
        },
      };
    },
    async runTransaction(fn) {
      const reads = [], writes = [];
      attempts.push(reads);
      const result = await fn({
        getAll(...refs) {
          const { fieldMask } = refs.pop();
          assert.equal(writes.length, 0);
          const paths = refs.map(ref => ref.path);
          assert.equal(new Set(paths).size, paths.length);
          reads.push(paths);
          assert.ok(paths.length <= 16);
          const table = paths[0].startsWith('pushInstallations/') ? devices : claims;
          assert.deepEqual(fieldMask, table === devices ? ['expiresAt', 'registrationHash'] : ['installationId']);
          return refs.map(ref => ({ ref, id: ref.id, get: field => table.get(ref.id)?.[field] }));
        },
        delete: ref => writes.push(ref),
      });
      if (conflict?.(reads[0])) throw Object.assign(new Error('transaction aborted'), { code: 10 });
      for (const ref of writes) (ref.path.startsWith('pushInstallations/') ? devices : claims).delete(ref.id);
      return result;
    },
  };
  return { pages, attempts, devices, claims, prune: () => new PushStore(db, () => 10).prune() };
}

test('push cleanup projects IDs, batches reads and respects the twenty-page cap', async () => {
  const f = fixture(2005);
  assert.deepEqual(await f.prune(), { deleted: 2000 });
  assert.deepEqual(f.pages, Array(20).fill(100));
  assert.equal(f.attempts.length, 140);
  assert.ok(f.attempts.every(reads => reads.length === 2));
  assert.equal(f.claims.size, 5);
  assert.deepEqual(await f.prune(), { deleted: 5 });
  assert.deepEqual(await f.prune(), { deleted: 0 });
  assert.equal(f.devices.size, 0);
  assert.equal(f.claims.size, 0);
});

test('cleanup splits contended batches and preserves renewals, transferred claims and stale claim links', async () => {
  const f = fixture(12, {
    onScan(devices, claims, expiry) {
      devices.get('0').expiresAt = expiry(20);
      claims.get('hash1').installationId = 'new';
      devices.delete('2');
      devices.get('3').registrationHash = null;
      devices.get('4').registrationHash = 'hash5';
      claims.get('hash6').installationId = '7';
    },
    conflict: paths => paths.length > 6,
  });
  assert.deepEqual(await f.prune(), { deleted: 10 });
  assert.deepEqual(f.attempts.map(reads => reads[0].length), [12, 6, 6]);
  assert.deepEqual([...f.devices.keys()], ['0']);
  assert.deepEqual([...f.claims.keys()], ['hash0', 'hash1', 'hash2', 'hash3', 'hash4', 'hash6']);
  assert.equal(f.claims.get('hash1').installationId, 'new');
});
