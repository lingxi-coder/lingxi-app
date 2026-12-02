import { useCallback, useEffect, useRef, useState } from 'react';

/** How long the width must stay as it is before it is written to the settings file: a drag changes it on every pointer move. */
const SAVE_AFTER_MS = 400;

export interface TeamsDrawer {
  /** The width to draw at: the one chosen in this window, else the saved one, else none (the panel's own default). */
  width: number | undefined;
  setWidth(width: number): void;
}

/**
 * Persist the docked panel width once it settles so each pointer move does not write settings.
 * Skip a write when the saved width already matches.
 */
export function useTeamsDrawer({ savedWidth, save }: { savedWidth: number | undefined; save(width: number): void }): TeamsDrawer {
  const [chosen, setChosen] = useState<number>();
  const saved = useRef(savedWidth);
  saved.current = savedWidth;
  const write = useRef(save);
  write.current = save;
  const waiting = useRef<{ timer: ReturnType<typeof setTimeout>; width: number }>();

  const flush = useCallback(() => {
    const pending = waiting.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    waiting.current = undefined;
    if (pending.width !== saved.current) write.current(pending.width);
  }, []);
  const setWidth = useCallback((width: number) => {
    setChosen(width);
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = { width, timer: setTimeout(flush, SAVE_AFTER_MS) };
  }, [flush]);
  // A width chosen just before the window goes away is still saved.
  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [flush]);

  return { width: chosen ?? savedWidth, setWidth };
}
