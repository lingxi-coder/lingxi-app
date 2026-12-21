import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { BrowserWindow, MessageBoxOptions } from 'electron';

// The packaged suite operates the real native sheet. This stand-in lets us
// deliver an approval after cancellation, which the operating system normally
// suppresses, and inspect listener lifetimes without using desktop permissions.
const fixture = 'data:text/javascript,export const dialog={}';
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'electron') return { shortCircuit: true, url: fixture };
    return next(id, context);
  },
});
const { dialog } = await import(fixture);
const { reviewRoomSpeech, confirmVoice } = await import('../src/main/teams/roomReview');
hooks.deregister();

function prepare() {
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  const parent = win as unknown as BrowserWindow;
  const job = new AbortController();
  let answer!: (result: { response: number }) => void;
  let box!: MessageBoxOptions;
  let opened = 0;
  dialog.showMessageBox = (owner: BrowserWindow, options: MessageBoxOptions) => {
    assert.equal(owner, parent);
    box = options;
    opened++;
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  return {
    job,
    win,
    contents,
    get box() {
      return box;
    },
    get opened() {
      return opened;
    },
    request: () => confirmVoice(parent, 'Allow speech?', 'File on this device', job.signal),
    review: () => reviewRoomSpeech(parent, 'Planner', 'Simulated proposal', job.signal),
    answer: (response: number) => answer({ response }),
    verifyClosed() {
      assert.deepEqual(win.eventNames(), []);
      assert.deepEqual(contents.eventNames(), []);
      assert.equal(getEventListeners(job.signal, 'abort').length, 0);
    },
  };
}

test('room review requires a live window and a live turn', async () => {
  const f = prepare();
  assert.equal(await reviewRoomSpeech(undefined, 'Planner', 'Draft', f.job.signal), false);
  f.job.abort();
  assert.equal(await f.review(), false);
  assert.equal(f.opened, 0);
  f.verifyClosed();
});

test('room review is single-flight, defaults to cancellation and detaches before job cleanup', async () => {
  const f = prepare();
  const first = f.review();
  assert.equal(await f.review(), false);
  assert.equal(f.opened, 1);
  assert.equal(f.box.defaultId, 0);
  assert.equal(f.box.cancelId, 0);
  assert.equal(f.box.detail, 'Simulated proposal');
  f.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(f.box.signal?.aborted, false);
  f.answer(0);
  assert.equal(await first, false);
  f.verifyClosed();
  const second = f.review();
  f.answer(1);
  assert.equal(await second, true);
  f.verifyClosed();
  f.job.abort();
  assert.equal(f.box.signal?.aborted, false);
});

for (const action of ['revocation', 'close', 'navigation', 'crash', 'timeout']) {
  test('a delayed Allow after ' + action + ' never authorizes speech', async (t) => {
    const f = prepare();
    if (action === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = f.review();
    if (action === 'timeout') t.mock.timers.tick(30000);
    if (action === 'revocation') f.job.abort();
    if (action === 'close') f.win.emit('closed');
    if (action === 'navigation') f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    if (action === 'crash') f.contents.emit('render-process-gone');
    assert.equal(f.box.signal?.aborted, true);
    f.answer(1);
    assert.equal(await pending, false);
    f.verifyClosed();
  });
}

test('private voice and room speech cannot compete for one native confirmation', async () => {
  const f = prepare();
  const pending = f.request();
  assert.equal(f.box.detail, 'File on this device');
  assert.equal(await f.review(), false);
  assert.equal(f.opened, 1);
  f.job.abort();
  assert.equal(f.box.signal?.aborted, true);
  f.answer(1);
  assert.equal(await pending, false);
  f.verifyClosed();
});
