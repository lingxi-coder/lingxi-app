import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewHunks, reviewLines, splitReviewLines, reviewLayout, reviewWindow, REVIEW_HEADER_HEIGHT, REVIEW_LINE_HEIGHT } from '../src/renderer/components/gitDiff';
test('review preserves per-file complete patches and Unicode, with independent hunk ranges', () => {
 const patch = 'diff --git a/a b/a\nindex 123..456 100644\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-old\n+中文\n tail\n@@ -20 +20 @@\n-x\n+y\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -2 +2 @@\n-a\n+b\n';
 const hunks = reviewHunks(patch); assert.equal(hunks.length, 3); assert.match(hunks[1].patch, /^diff --git a\/a b\/a\n/); assert.ok(!hunks[1].patch.includes('中文')); assert.match(hunks[2].patch, /^diff --git a\/b b\/b\n/);
 const lines = reviewLines(hunks[0]); assert.deepEqual(lines.map(l=>[l.old,l.next,l.text]), [[1,undefined,'old'],[undefined,1,'中文'],[2,2,'tail']]);
 const split = splitReviewLines(lines); assert.equal(split.length, 2); assert.equal(split[0][0]?.kind, 'remove'); assert.equal(split[0][1]?.kind, 'add');
});
test('review handles added-only hunks and no-newline markers without fabricated line numbers', () => {
 const hunks = reviewHunks('diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n');
 const lines = reviewLines(hunks[0]); assert.equal(lines[2].kind, 'note'); assert.equal(lines[2].next, undefined); assert.equal(splitReviewLines(lines).length, 3);
});

test('single and split views bound mounted rows and retain the entire 50k-line stage patch', () => {
  const patch = 'diff --git a/demo b/demo\n--- a/demo\n+++ b/demo\n@@ -0,0 +1,50000 @@\n' + '+hello\n'.repeat(50_000);
  const hunks = reviewHunks(patch);
  for (const split of [false, true]) {
    const layout = reviewLayout(hunks, split);
    assert.equal(layout.height, REVIEW_HEADER_HEIGHT + 50_000 * REVIEW_LINE_HEIGHT);
    for (const offset of [0, 330_000, layout.height - 650]) {
      const window = reviewWindow(layout, offset, 650);
      assert.equal(window.length, 1);
      const { header, block, from, to } = window[0];
      assert.equal(header, offset === 0);
      assert.ok(to - from > 0 && to - from < 60);
      assert.equal(block.hunk.patch, patch);
      if (offset === layout.height - 650) {
        assert.equal(to, 50_000);
        const last = block.rows[to - 1];
        assert.equal(Array.isArray(last) ? last[1]?.next : last.next, 50_000);
      }
    }
  }
});

test('many hunk headers share the row window and maintain original offsets', () => {
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n' + '@@ -1 +1 @@\n-a\n+b\n'.repeat(4_000);
  const layout = reviewLayout(reviewHunks(patch), true);
  const visible = reviewWindow(layout, 1000 * (REVIEW_HEADER_HEIGHT + REVIEW_LINE_HEIGHT), 500);
  assert.ok(visible.length < 24);
  assert.ok(visible.some(item => item.index === 1000 && item.header && item.to === 1));
});
