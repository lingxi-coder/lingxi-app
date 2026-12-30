import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('settings owner teardown during pending credential persistence ignores the late result', async () => {
  const result = await runRendererFixture('settings-transaction', {
    optimizeEntry: true,
    dedupe: [],
  });
  assert.equal(result.connectionTestErrorBeforeDelete, true);
  assert.equal(result.connectionTestErrorAfterDelete, false);
  assert.deepEqual(result.busyState, {
    closeDisabled: false,
    state: { persistencePending: true, restartCalls: 0, closeCalls: 0, activeSessionId: 'session-a', activeWork: false },
  });
  assert.deepEqual(result.afterClose, { persistencePending: true, restartCalls: 0, closeCalls: 1, activeSessionId: 'session-a', activeWork: false });
  assert.deepEqual(result.afterLateResult, { persistencePending: false, restartCalls: 0, closeCalls: 1, activeSessionId: 'session-b', activeWork: true });
});
