import { pooled } from './async-work.mjs';

export function tableSummary({ dataset, title, mode, messageId }) {
  return { dataset, title, mode, messageId, sourceAlias: 'records' };
}

// Query in document ID order. Continue past ineligible rows without disclosing
// their IDs. Only a returned table may supply the externally visible cursor.
export async function tablePage({ after, limit }, scan, authorize) {
  const datasets = [];
  for (;;) {
    const size = limit + 1;
    const rows = await scan(after, size);
    const checked = new Array(rows.length);
    await pooled(Array.from(rows.keys()), async index => {
      checked[index] = await authorize(rows[index]);
    }, 4);
    for (const row of checked) {
      if (!row) continue;
      if (datasets.length === limit) return { status: 'ok', datasets, cursor: datasets.at(-1).dataset };
      datasets.push(tableSummary(row));
    }
    if (rows.length < size) return { status: 'ok', datasets };
    after = rows.at(-1).dataset;
  }
}
