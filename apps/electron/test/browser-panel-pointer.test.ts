import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelPointerCommand, viewport } from '../src/shared/browserPanel.js';

test('fractional edges and lost pointer capture never dispatch outside the page', () => {
  const rect = { left: 0.25, top: 0.75, width: viewport.width / 2, height: viewport.height / 2 };
  const pointer = (clientX: number, clientY: number) => ({ clientX, clientY });
  for (const action of ['move', 'click', 'pick', 'scroll'] as const) {
    for (const pos of [pointer(0,1), pointer(1,0), pointer(rect.left+rect.width,1), pointer(1,rect.top+rect.height)]) {
      assert.equal(panelPointerCommand(action,'doc',rect,{ ...pos,deltaY:1 }),undefined);
    }
  }
  assert.deepEqual(panelPointerCommand('pick','doc',rect,pointer(rect.left,rect.top)),{ action:'pick',document:'doc',x:0,y:0 });
  assert.equal(panelPointerCommand('scroll','doc',rect,{ ...pointer(1,1),deltaY:0 }),undefined);
  assert.equal(panelPointerCommand('click','doc',{ ...rect,width:0 },pointer(1,1)),undefined);
});

test('a moved, resized or zoomed frame uses the current bounds and ignores the old location', () => {
  for (const factor of [0.67, 0.8, 1, 1.1, 1.25, 1.5, 2]) {
    for (const width of [337.375, 491.5, 843.75]) {
      const rect = { left: width / 7, top: width / 11, width: width * factor, height: (width * factor * viewport.height) / viewport.width };
      const moved = { ...rect, left: rect.left + rect.width, top: rect.top + rect.height };
      for (const action of ['click', 'move', 'scroll', 'pick'] as const) {
        const center = (frame: typeof rect) => ({
          clientX: frame.left + frame.width * 0.5,
          clientY: frame.top + frame.height * 0.5,
          deltaY: -factor,
        });
        const before = panelPointerCommand(action, 'live', rect, center(rect));
        const after = panelPointerCommand(action, 'live', moved, center(moved));
        assert.ok(before && after && 'x' in before && 'x' in after);
        for (const point of [before, after]) {
          assert.ok(Math.abs(point.x - viewport.width / 2) <= 1);
          assert.ok(Math.abs(point.y - viewport.height / 2) <= 1);
        }
        assert.equal(panelPointerCommand(action, 'live', moved, center(rect)), undefined);
        assert.equal(panelPointerCommand(action, 'live', moved, { ...center(moved), clientX: NaN }), undefined);
      }
    }
  }
});
