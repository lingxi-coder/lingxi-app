import assert from 'node:assert/strict';
import { test } from 'node:test';
import electronBinary from 'electron';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('runtime disposal and metadata callbacks retain their current session owner', async () => {
  // Match the public renderer when shared Teams modules sit outside this Vite root.
  const result = await runRendererFixture('runtime-lifecycle', {
    timeoutMs: 45_000,
    dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
    executable: electronBinary,
  });
  for (const key of ['initializationPreserved', 'disposedOwnerCleared', 'staleBootstrapIgnored', 'staleMetadataIgnored', 'backgroundOwnerPreserved', 'currentErrorsVisible', 'navigationErrorsOwned', 'replacementGapSkipped', 'replacementReattached', 'failedSpaceSwitchRetry', 'scheduledSpaceRefreshed', 'audioOwnerPreserved', 'admittedFlowDuringNavigation']) assert.equal(result[key], true, key);
});
