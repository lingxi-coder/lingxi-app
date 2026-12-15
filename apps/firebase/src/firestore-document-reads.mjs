// Share complete document snapshots across readers in a single transaction.
// Each microtask batches its pending paths before any dependent reads begin.
// Only seed with complete snapshots already read from this transaction.
export function batchDocumentReads(tx, known = []) {
  const snapshots = new Map(known.map(doc => [doc.ref.path, Promise.resolve(doc)]));
  let pending = new Map();
  async function flush() {
    const entries = [...pending.values()];
    pending = new Map();
    for (let offset = 0; offset < entries.length; offset += 250) {
      const batch = entries.slice(offset, offset + 250);
      try {
        const docs = await tx.getAll(...batch.map(entry => entry.ref));
        batch.forEach((entry, i) => entry.resolve(docs[i]));
      } catch (error) {
        batch.forEach(entry => entry.reject(error));
      }
    }
  }
  function get(ref) {
    // Queries, including a collection read, retain their own filters and cursor.
    if (typeof ref.path !== 'string' || typeof ref.where === 'function') return tx.get(ref);
    if (!snapshots.has(ref.path)) {
      const snapshot = new Promise((resolve, reject) => {
        if (!pending.size) queueMicrotask(flush);
        pending.set(ref.path, { ref, resolve, reject });
      });
      snapshots.set(ref.path, snapshot);
    }
    return snapshots.get(ref.path);
  }
  return { get, getAll: (...refs) => refs.at(-1)?.fieldMask ? tx.getAll(...refs) : Promise.all(refs.map(get)) };
}
