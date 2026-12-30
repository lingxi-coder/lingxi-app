import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('expired account uses an interactive full-screen sign-in and retains local work', async () => {
  const result = await runRendererFixture('account-gate', {
    timeoutMs: 45_000,
    optimizeEntry: true,
    dedupe: ['react', 'react-dom', 'qrcode-generator'],
  });
  for (const key of ['fullScreen', 'backgroundHidden', 'keyboardNavigation', 'nativeClick', 'retryAfterTimeout', 'lateReplyIgnored', 'draftPreserved', 'manualSignInFullScreen']) assert.equal(result[key], true, key);
});
