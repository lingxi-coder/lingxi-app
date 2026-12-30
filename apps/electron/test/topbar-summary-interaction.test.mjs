import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

for (const controlsOnly of [false, true]) {
  test(controlsOnly ? 'real Electron inspector header controls respond to mouse input' : 'real Electron workspace keeps summary pinned with independent details and sources access', async () => {
    const result = await runRendererFixture('topbar-summary', {
      timeoutMs: 35_000,
      args: controlsOnly ? ['--inspector-controls-only'] : [],
    });
    if (controlsOnly) {
      assert.deepEqual(result.controls, ['summary', 'expand', 'restore', 'hide']);
      return;
    }
    assert.equal(result.checks.length, 9);
    assert.deepEqual(result.overview.sections, ['Outputs', 'Subagents', 'Sources']);
    assert.equal(result.overview.width, 300);
    assert.deepEqual(result.heights, { chat: 40, detail: 0, panel: 390 });
  });
}
