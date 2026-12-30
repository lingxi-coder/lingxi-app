import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('SettingsBackground makes inline prompts inert while settings is open and restores them on close', async () => {
  const result = await runRendererFixture('settings-background', { dedupe: [] });
  assert.deepEqual(result.open, {
    inert: true,
    ariaHidden: 'true',
    backgroundFocusable: false,
    promptInsideInert: true,
    promptFocusable: false,
  });
  assert.deepEqual(result.closed, {
    inert: false,
    ariaHidden: null,
    backgroundFocusable: true,
    promptFocusable: true,
  });
});
