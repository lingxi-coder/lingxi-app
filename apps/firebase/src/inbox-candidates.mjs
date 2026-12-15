// Cache projected candidates only. Membership, target visibility, receipt validity and
// expiry are evaluated in the caller's live transaction on every request.
const minimum = 50, maximum = 2048, capacity = 4096;
const lifetime = 60_000;

function delta(previous, current, notices) {
  const ids = new Set();
  for (const key of previous.keys()) if (!current.has(key)) return;
  for (const [key, { revision, historyFloor, changes }] of current) {
    const before = previous.get(key) ?? 0;
    if (before === revision) continue;
    if (revision < before || !Array.isArray(changes) || !changes.length) return;
    // A notification shard holds the last commit, an inbox shard a bounded history.
    if (notices ? revision !== before + 1 : !Number.isSafeInteger(historyFloor) || historyFloor > before) return;
    for (const change of changes) {
      if (!notices && !Number.isSafeInteger(change.revision)) return;
      if (!notices && change.revision <= before) continue;
      const id = notices ? change.id : change.key;
      if (typeof id !== 'string' || !id || id.includes('/')) return;
      ids.add(id);
    }
    if (!notices && !changes.some(change => change.revision === revision)) return;
  }
  if (ids.size <= 100) return [...ids];
}

export class InboxCandidates {
  #entries = new Map();
  #size = 0;

  #drop(key) {
    const prior = this.#entries.get(key);
    if (!prior) return;
    this.#size -= prior.rows.size;
    this.#entries.delete(key);
  }

  // Do not keep Firestore snapshots, account handles, message text or authorization results.
  async *pages(tx, account, { scope, signals, fields, accepts, pageSize, read }) {
    const notices = signals === 'notificationBadges';
    const key = JSON.stringify([account.path, scope]);
    const now = Date.now();
    for (const [id, entry] of this.#entries) if (entry.expires <= now) this.#drop(id);
    const prior = this.#entries.get(key);
    const versions = async () => {
      const snapshot = await tx.get(account.collection(signals).select('revision', 'historyFloor', 'changes', 'count'));
      const result = new Map();
      for (const doc of snapshot.docs) {
        const value = doc.data();
        if (!Number.isSafeInteger(value.revision) || value.revision < 1) return;
        result.set(doc.id, value);
      }
      return result.size ? result : undefined;
    };
    let current, rows;
    if (prior) {
      current = await versions();
      const ids = current && delta(prior.revisions, current, notices);
      if (ids) {
        rows = prior.rows;
        if (ids.length) {
          const source = account.collection(notices ? 'inboxNotices' : 'inbox');
          const docs = await tx.getAll(...ids.map(id => source.doc(id)), { fieldMask: fields });
          rows = new Map(rows);
          for (const doc of docs) {
            const row = doc.data();
            if (row && accepts(row)) rows.set(doc.id, row);
            else rows.delete(doc.id);
          }
        }
        const values = [...rows.values()];
        for (let i = 0; i < values.length; i += pageSize) yield values.slice(i, i + pageSize);
      }
    }
    if (!rows) {
      rows = new Map();
      for await (const docs of read()) {
        const values = docs.map(doc => doc.data());
        if (rows && rows.size + docs.length <= maximum) docs.forEach((doc, i) => rows.set(doc.id, values[i]));
        else rows = undefined;
        yield values;
      }
    }
    // Small lists cost less to read directly. Large lists stay streamed and never displace the cache.
    if (this.#entries.get(key) !== prior) return;
    if (!rows || rows.size < minimum || rows.size > maximum) { this.#drop(key); return; }
    current ??= await versions();
    if (this.#entries.get(key) !== prior) return;
    this.#drop(key);
    if (!current) return;
    if (notices) {
      // Retention or a writer outside the versioned transaction can leave incomplete
      // shards. Only reuse a list whose unseen rows agree with the authoritative counters.
      let unseen = 0, reported = 0;
      for (const row of rows.values()) if (row.seenAt === null) unseen++;
      for (const signal of current.values()) {
        if (!Number.isSafeInteger(signal.count) || signal.count < 0) return;
        reported += signal.count;
      }
      if (reported !== unseen) return;
    }
    while (this.#size + rows.size > capacity) this.#drop(this.#entries.keys().next().value);
    const revisions = new Map(Array.from(current, ([id, value]) => [id, value.revision]));
    this.#entries.set(key, { rows, revisions, expires: prior?.expires ?? now + lifetime });
    this.#size += rows.size;
  }
}
