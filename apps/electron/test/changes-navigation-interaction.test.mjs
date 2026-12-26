import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInternalDesktopFixture } from './fixtures/internal-desktop-fixture.mjs';

test('changes navigation works without a session and preserves chat state', async () => {
  const result = await runInternalDesktopFixture('changes-navigation', { timeoutMs: 35_000 });
  for (const name of ['sideChatDoesNotHideReview', 'chatStatePreserved', 'reviewWithoutSession', 'liveCountAndCleanState', 'noProjectFeedback', 'nonRepositoryFeedback']) assert.equal(result[name], true, name);
});
