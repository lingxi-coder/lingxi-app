import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { BrowserWindow } from 'electron';
import { presentMainWindow, watchMacWindow } from '../src/main/mainWindowRecovery';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: string[] = [];
  const state = { visible: true, focused: true, enabled: true, active: true, minimized: false, destroyed: false, full: true };
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => state.destroyed, invalidate: () => calls.push('paint'),
    }),
    isVisible: () => state.visible, isDestroyed: () => state.destroyed, isFocused: () => state.focused,
    isMinimized: () => state.minimized, isEnabled: () => state.enabled,
    isFullScreen: () => state.full,
    setFullScreen: (value: boolean) => calls.push(value ? 'enter' : 'leave'),
    restore: () => calls.push('restore'), show: () => calls.push('show'), focus: () => calls.push('focus'),
  }) as unknown as BrowserWindow;
  const update = watchMacWindow(win, () => state.active, phase => calls.push(phase));
  return { win, state, calls, update, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('restore precedes presentation and destroyed windows stay closed', t => {
  const { win, state, calls } = fixture(t);
  state.minimized = true;
  presentMainWindow(win);
  state.destroyed = true;
  presentMainWindow(win);
  assert.deepEqual(calls, ['restore', 'show', 'focus']);
});

test('ordinary Space switches, visibility recovery and lifecycle cancellation are silent', t => {
  const { win, update, calls, tick } = fixture(t);
  update(true); tick(1400); update(false); tick(5000);
  for (const event of ['blur', 'hide', 'minimize', 'closed']) {
    update(true); tick(500); win.emit(event); tick(5000);
  }
  assert.deepEqual(calls, []);
});

test('rechecks lock, sheet, focus, minimized and destroyed states after the delay', t => {
  const { state, update, calls, tick } = fixture(t);
  for (const key of ['active', 'enabled', 'focused', 'minimized', 'destroyed'] as const) {
    update(true);
    state[key] = !state[key];
    tick(5000);
    state[key] = !state[key];
  }
  assert.deepEqual(calls, []);
});

test('coalesces samples and cancels escalation when presentation works', t => {
  const { update, calls, tick } = fixture(t);
  update(true); tick(2000); update(true); tick(500);
  update(false); tick(10000);
  assert.deepEqual(calls, ['present', 'show', 'focus', 'paint']);
});

test('persistent incident resets full screen once, waiting for native completion', t => {
  const { state, update, win, calls, tick } = fixture(t);
  update(true); tick(2500); tick(2000);
  assert.equal(calls.at(-1), 'leave');
  tick(500);
  win.emit('hide');
  state.full = false;
  win.emit('leave-full-screen');
  win.emit('show');
  update(false);
  tick(150);
  assert.deepEqual(calls, ['present', 'show', 'focus', 'paint', 'reset_full_screen', 'leave', 'enter']);
});

test('a delayed native event cannot undo a later user action', t => {
  const { win, state, calls, update, tick } = fixture(t);
  update(true); tick(2500); tick(2000); tick(6000);
  state.full = false;
  win.emit('leave-full-screen'); tick(100);
  assert.equal(calls.at(-1), 'leave');
});

test('windowed mode never enters full screen', t => {
  const { state, calls, update, tick } = fixture(t);
  state.full = false;
  update(true); tick(2500); tick(2000);
  assert.deepEqual(calls, ['present', 'show', 'focus', 'paint']);
});

test('a hidden window or another focused app cancels re-entry after native exit', t => {
  const { win, state, calls, update, tick } = fixture(t);
  update(true); tick(2500); tick(2000);
  state.full = false;
  win.emit('leave-full-screen');
  state.visible = false;
  tick(200);
  assert.equal(calls.at(-1), 'leave');
});

test('a failed transition cannot cause a full-screen loop', t => {
  const { win, state, calls, update, tick } = fixture(t);
  update(true); tick(2500); tick(2000);
  state.full = false;
  win.emit('leave-full-screen'); update(false); tick(200);
  state.full = true;
  win.emit('hide'); update(true); tick(2500); tick(2000);
  assert.equal(calls.filter(call => call === 'leave').length, 1);
});
