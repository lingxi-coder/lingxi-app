/** Schedule from completion so a slow workspace cannot invalidate its own result.
 * A manual read starts immediately and takes ownership of the next tick. */
export function pollScheduledTasks(read: (quiet: boolean) => Promise<void>) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = async (quiet = false) => {
    const current = ++generation;
    clearTimeout(timer);
    try {
      await read(quiet);
    } finally {
      if (current === generation) timer = setTimeout(() => void refresh(true), 15_000);
    }
  };
  void refresh();
  return {
    refresh,
    stop() { ++generation; clearTimeout(timer); },
  };
}
