import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inboxBootstrapID } from '../src/inbox-queue.mjs';
import { recoverInboxWork } from '../src/inbox-recovery.mjs';

for (const work of ['bootstrap', 'readBatch', 'fold', 'replyBids']) {
  test(work + ' resumes the next page even when every worker encounters an initial error', async () => {
    const rows = Array.from({ length: 33 }, (_, i) => {
      const key = String(i + 1).padStart(2, '0');
      const id = work === 'bootstrap' ? inboxBootstrapID : key;
      const owner = work === 'replyBids' ? 'teams' : 'users';
      const path = work === 'fold' ? 'inboxFoldJobs/' + key : owner + '/' + key + '/jobs/' + id;
      const parent = { id: key, parent: { path: owner } };
      return { id, ref: { path, parent: { parent } }, get: () => 100, data: () => ({ ticket: 'ticket', ref: { id } }) };
    });
    let size, offset = 0, attempts = 0;
    const pages = [];
    const db = {
      collectionGroup: () => db, collection: () => db, where: () => db, orderBy: () => db,
      select: () => db, limit(n) { size = n; return db; }, doc: path => ({ path }),
      startAfter(at, last) {
        assert.equal(at, 100);
        assert.equal(last.path ?? last, work === 'fold' ? rows[31].id : rows[31].ref.path);
        offset = 32;
        return db;
      },
      async get() {
        const docs = rows.slice(offset, offset + size);
        return { docs, size: docs.length };
      },
    };
    const resume = () => {
      if (++attempts <= 8) throw new Error('try again');
      return true;
    };
    const jobs = {
      store: { db }, async enqueue(payload, name) {
        if (payload.type === 'inboxRecovery') pages.push({ payload, name });
        else resume();
      },
      foldLease: ref => ({ path: 'inboxFoldJobs/' + ref.id }), wake: resume,
      rounds: { async settle() { return { settled: resume() }; } },
    };
    const request = { work, cutoff: 600000 };
    await assert.rejects(recoverInboxWork(jobs, request), /try again/);
    assert.equal(attempts, 32);
    assert.equal(pages.length, 1);
    const result = await recoverInboxWork(jobs, request);
    assert.equal(result.resumed, 32);
    assert.deepEqual(pages[1], pages[0]);
    const last = await recoverInboxWork(jobs, pages[0].payload);
    assert.equal(last.resumed, 1);
    assert.equal(pages.length, 2);
  });
}
