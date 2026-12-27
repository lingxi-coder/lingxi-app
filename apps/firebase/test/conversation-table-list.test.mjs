import assert from 'node:assert/strict';
import test from 'node:test';
import { tablePage } from '../src/conversation-table-list.mjs';

const fields = Array.from({ length: 32 }, (_, i) => ({ id: 'f' + i, label: '销售记录第' + i + '天', type: 'number' }));
const table = i => ({ dataset: 'bot_' + String(i).padStart(5, '0'), title: '销售'.repeat(60),
  fields, mode: 'edit', messageId: 'viz_' + i, grant: 'private', audience: { alice: 1 } });

test('wide tables fit the response bound and every visible table beyond 64 remains discoverable', async () => {
  const rows = Array.from({ length: 117 }, (_, i) => table(i));
  const visible = rows.filter((_, i) => i >= 42 && i % 10 !== 2);
  assert.ok(Buffer.byteLength(JSON.stringify(visible.slice(0, 32))) > 65536);
  assert.ok(visible.length > 64);
  const scan = async (after, size) => rows.filter(row => !after || row.dataset > after).slice(0, size);
  const authorize = async row => visible.includes(row) ? row : null;
  const received = [];
  let after;
  do {
    const page = await tablePage({ limit: 20, after }, scan, authorize);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 65536);
    assert.ok(page.datasets.length <= 20);
    for (const summary of page.datasets) {
      assert.deepEqual(Object.keys(summary).sort(), ['dataset', 'messageId', 'mode', 'sourceAlias', 'title']);
      received.push(summary.dataset);
    }
    after = page.cursor;
    if (after) assert.equal(after, received.at(-1));
    assert.ok(received.length <= visible.length);
  } while (after);
  assert.deepEqual(received, visible.map(row => row.dataset));
});

test('lookahead skips revoked grants, preserves order, and hides the last inaccessible ID', async () => {
  const rows = [1, 2, 3, 4].map(table);
  const scan = async (after, size) => rows.filter(row => !after || row.dataset > after).slice(0, size);
  const authorize = async row => row === rows[1] || row === rows[3] ? null : row;
  const first = await tablePage({ limit: 1 }, scan, authorize);
  assert.equal(first.cursor, rows[0].dataset);
  const last = await tablePage({ limit: 1, after: first.cursor }, scan, authorize);
  assert.deepEqual(last.datasets.map(x => x.dataset), [rows[2].dataset]);
  assert.equal(last.cursor, undefined);
  await assert.rejects(tablePage({ limit: 1 }, scan, async () => { throw new Error('offline'); }), /offline/);
});
