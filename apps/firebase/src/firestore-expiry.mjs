import { waitForWork } from './async-work.mjs';

// Delete only the selected versions. A concurrent renewal may extend expiry.
export async function deleteExpiredSnapshots(db, query) {
  const writer = db.bulkWriter();
  try {
    for (let page = 0; page < 20; page++) {
      const snapshot = await query.limit(100).get();
      if (snapshot.empty) return false;
      const writes = snapshot.docs.map(async doc => {
        try {
          await writer.delete(doc.ref, { lastUpdateTime: doc.updateTime });
        } catch (error) {
          if (error.code !== 5 && error.code !== 9) throw error;
        }
      });
      await waitForWork([writer.flush(), ...writes]);
    }
    return !(await query.limit(1).get()).empty;
  } finally {
    await writer.close();
  }
}
