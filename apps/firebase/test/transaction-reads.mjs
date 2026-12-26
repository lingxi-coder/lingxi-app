// Observe actual transaction attempts without replacing the emulator's locking or retries.
export function traceReads(t, db) {
  const run = db.runTransaction.bind(db), attempts = [];
  t.mock.method(db, 'runTransaction', (callback, options) => run(tx => {
    const paths = [], get = tx.get.bind(tx), getAll = tx.getAll.bind(tx);
    attempts.push(paths);
    tx.get = ref => {
      paths.push(ref.path);
      return get(ref);
    };
    tx.getAll = (...refs) => {
      paths.push(...refs.filter(ref => ref.path).map(ref => ref.path));
      return getAll(...refs);
    };
    return callback(tx);
  }, options));
  return attempts;
}
