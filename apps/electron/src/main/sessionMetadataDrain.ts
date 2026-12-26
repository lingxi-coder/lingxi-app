// Bounds a quit attempt, never the lifetime of an admitted metadata write.
const METADATA_QUIT_GRACE_MS = 5_000;

/** A timed-out observer leaves the operation, its owner and recovery intact. */
export function observeMetadataDrain(waiters: Set<() => void>): Promise<boolean> {
  return new Promise(resolve => {
    const drained = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.delete(drained);
      resolve(false);
    }, METADATA_QUIT_GRACE_MS);
    waiters.add(drained);
  });
}
