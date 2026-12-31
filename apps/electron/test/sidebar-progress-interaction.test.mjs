import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('sidebar running progress stays right aligned and vertically centered', async () => {
  const result = await runRendererFixture('sidebar-progress', { optimizeEntry: true });
  assert.equal(result.bars.length, 4);
  for (const bar of result.bars) {
    // 12px at `right: 10px`, not the 16px at `right: 8px` this ring shipped
    // with: "Reduce sidebar activity indicator visual weight" shrank it in
    // the stylesheet alone, and these numbers were left behind. The
    // alignment assertions below are the ones that describe the contract.
    assert.ok(Math.abs(bar.rightGap - 10) < 1, JSON.stringify(bar));
    assert.ok(Math.abs(bar.centerOffset) < 1, JSON.stringify(bar));
    assert.equal(bar.width, 12);
    assert.equal(bar.height, 12);
    assert.notEqual(bar.animation, 'none');
  }
  assert.equal(result.pendingCount, 1);
  assert.ok(Math.abs(result.badge.rightGap - 10) < 1, JSON.stringify(result.badge));
  assert.equal(result.badge.truncated, true);
  assert.equal(result.badge.accessible, true);
  assert.equal(result.errorCount, 1);
  assert.equal(result.searchFilters, true);
  assert.equal(result.collapsed, true);
  assert.equal(result.reducedMotion, true);
  assert.equal(result.opening, true);
  assert.equal(result.settled, true);
});
