import type { BrowserWindow } from 'electron';

export function presentMainWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

// macOS can leave a full-screen Space occluded even after its key window
// regains focus. Allow ordinary Space animations to finish before intervening.
export function watchMacWindow(
  window: BrowserWindow,
  canPresent: () => boolean,
  report: (phase: string) => void,
): (hiddenAndFocused: boolean) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let returning = false;
  let attempted = false;
  let nextFullScreenReset = 0;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const reset = () => {
    cancel();
    returning = false;
    attempted = false;
  };
  const foreground = () => !window.isDestroyed() && !window.webContents.isDestroyed()
    && window.isFocused() && !window.isMinimized() && window.isEnabled() && canPresent();

  window.on('blur', reset);
  window.on('minimize', reset);
  // AppKit sends hide before leave-full-screen even for a focused, visible
  // window. A real hide is checked again before re-entering full screen.
  window.on('hide', () => { if (!returning) reset(); });
  window.once('closed', reset);
  window.webContents.on('did-start-loading', reset);
  window.on('leave-full-screen', () => {
    if (!returning) return;
    cancel();
    // Electron's native full-screen transition is asynchronous.
    timer = setTimeout(() => {
      timer = undefined;
      returning = false;
      if (foreground() && window.isVisible() && !window.isFullScreen()) window.setFullScreen(true);
    }, 150);
  });

  return hiddenAndFocused => {
    if (!hiddenAndFocused) {
      if (!returning) cancel();
      attempted = false;
      return;
    }
    if (timer || returning || attempted) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!foreground()) return;
      attempted = true;
      report('present');
      timer = setTimeout(() => {
        timer = undefined;
        if (!foreground() || !window.isFullScreen() || Date.now() < nextFullScreenReset) return;
        // The transition itself can generate a fresh hidden/focused sample.
        nextFullScreenReset = Date.now() + 30_000;
        report('reset_full_screen');
        returning = true;
        // Never carry a stale transition into a later manual full-screen exit.
        timer = setTimeout(reset, 5000);
        window.setFullScreen(false);
      }, 2000);
      presentMainWindow(window);
      window.webContents.invalidate();
    }, 2500);
  };
}
