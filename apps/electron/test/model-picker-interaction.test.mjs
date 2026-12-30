/**
 * Where the composer's model list lands in a real window.
 *
 * The list flies out to the LEFT of the picker menu, and the menu is pinned to
 * the right end of the composer toolbar. `.desktop-workspace-upper` clips at
 * `overflow: hidden` from the sidebar's edge, so in a narrow workspace the
 * flyout was not merely cramped — its left portion, which is where every model
 * name is drawn, was cut off, leaving a blank sliver. Nothing in the unit tests
 * could see that: the widths were all "correct", the window just wasn't as wide
 * as they assumed. So this measures the rendered rectangles, and hit-tests the
 * first row's label, in an Electron window sized like the one that showed the
 * bug.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('the model list stays inside the workspace that clips it', async () => {
  const result = await runRendererFixture('composer-draft', {
    driver: 'model-picker-electron.mjs',
    dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
  });
  const { narrow, afterBack, wide } = result;

  // A 900px window with the default sidebar: the flyout does not fit beside
  // the menu, so the list drills down over it instead of off the edge.
  assert.equal(narrow.innerWidth, 900);
  assert.ok(
    narrow.submenu.left >= narrow.dock.left,
    `model list starts at ${narrow.submenu.left}, left of the workspace edge at ${narrow.dock.left}`,
  );
  assert.ok(
    narrow.submenu.right <= narrow.dock.right,
    `model list ends at ${narrow.submenu.right}, past the workspace edge at ${narrow.dock.right}`,
  );
  // The names are the reason the panel exists; a clipped panel keeps its
  // width and loses them, so the rectangle alone is not enough.
  assert.equal(narrow.firstRowLabel, 'OpenRouter Auto');
  assert.ok(narrow.firstRowReachable, 'the first model row was not reachable at its own label');
  assert.equal(narrow.submenu.width, 390);

  // Covering the menu would be a dead end without a way back to it.
  assert.deepEqual(afterBack, { rowLabel: 'ModelAuto', rowReachable: true });

  // Given the room, it still flies out beside the menu rather than covering
  // it — the fix is a fallback, not a new permanent layout.
  assert.equal(wide.innerWidth, 1400);
  assert.ok(
    wide.submenu.right <= wide.menu.left,
    `model list ends at ${wide.submenu.right}, overlapping the menu that starts at ${wide.menu.left}`,
  );
  assert.ok(
    wide.submenu.left >= wide.dock.left,
    `model list starts at ${wide.submenu.left}, left of the workspace edge at ${wide.dock.left}`,
  );
  assert.equal(wide.submenu.width, 390);
  assert.ok(wide.firstRowReachable, 'the first model row was not reachable at its own label');
});
