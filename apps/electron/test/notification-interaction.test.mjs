import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('notifications render in both themes and support dismissal, reading and disabled preferences', async () => {
  const result = await runRendererFixture('notification', {
    optimizeEntry: true,
    timeoutMs: 25_000,
    dedupe: ['react', 'react-dom', 'qrcode-generator'],
  });
  assert.equal(result.passed, true);
});
