/** Bound concurrent I/O, preserve input order and drain in-flight calls before returning an error. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency');
  const result = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  async function worker() {
    while (!failure && next < items.length) {
      const index = next++;
      try { result[index] = await map(items[index]!); }
      catch (error) { failure ??= { error }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  if (failure) throw failure.error;
  return result;
}
