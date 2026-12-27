// These short-lived browser processes do not need Chromium's optional
// best-effort work. On a loaded Mac, starting the throttled pool can block
// native shutdown long after the app's quit event. Leave packaged runs alone.
export const electronTestSwitches = process.platform === 'darwin' ? ['--disable-best-effort-tasks'] : [];

// Hidden fixtures need a frame clock and focus independent of CI host settings.
export async function configureFixtureWindow(window, { measureFrames = false, nativeInput = false } = {}) {
  // Xvfb and the Windows CI desktop need a mapped renderer for a live
  // frame clock and pointer capture. Focus emulation alone does neither.
  // Viewport-only fixtures must not steal focus from other tests.
  if (['linux', 'win32'].includes(process.platform) && process.env.CI) {
    if (nativeInput) {
      window.show();
      window.focus();
      window.webContents.focus();
    } else if (measureFrames) window.showInactive();
  }
  const contents = window.webContents;
  contents.setBackgroundThrottling(false);
  if (!contents.debugger.isAttached()) contents.debugger.attach('1.3');
  await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await contents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  });
}

export async function waitForFixture(contents, expression, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await contents.executeJavaScript(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Fixture condition timed out: ' + expression);
}

export async function settleFixtureAnimations(contents, selector) {
  // React starts entrance animations in a following frame. Let them start,
  // then require finite animations to finish before measuring geometry.
  await contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await waitForFixture(contents, '(() => { const element = document.querySelector(' + JSON.stringify(selector) + '); return element && element.getAnimations({ subtree: true }).every(animation => animation.effect?.getComputedTiming().iterations === Infinity || animation.playState === "finished" || animation.playState === "idle"); })()');
}
