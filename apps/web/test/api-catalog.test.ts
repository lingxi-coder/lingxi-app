import assert from 'node:assert/strict';
import test from 'node:test';
import { loadApiCatalog } from '../src/pages/DocsPage';

test('the shared API catalog times out during headers or body and caches only success', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  const pending = new Promise<never>(() => {});
  context.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    if (signals.length === 1) return pending;
    if (signals.length === 2) return { ok: true, json: () => pending };
    return Response.json({ entries: [] });
  });
  for (const calls of [1, 2]) {
    const first = loadApiCatalog();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loadApiCatalog(), first);
    assert.equal(signals.length, calls);
    assert.equal(signals[calls - 1].aborted, false);
    const failed = assert.rejects(first, { name: 'TimeoutError' });
    context.mock.timers.tick(20_001);
    await failed;
    assert.equal(signals[calls - 1].aborted, true);
  }
  const retry = loadApiCatalog();
  assert.deepEqual((await retry).entries, []);
  assert.equal(loadApiCatalog(), retry);
  assert.equal(signals.length, 3);
});
