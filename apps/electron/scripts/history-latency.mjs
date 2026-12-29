// Compare no-prefetch sweeps emitted by the Electron transcript replay.
// Keep the sweep as the unit of replication. Never print message payloads.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    median: (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1],
    max: sorted[n - 1],
  };
}

function summarize(runs) {
  const rows = runs.flat();
  return {
    samples: rows.length,
    visible: stats(rows.map(r => r[5])),
    catalog: stats(rows.map(r => r[1])),
    waitForResponse: stats(rows.map(r => r[2])),
    reducers: stats(rows.map(r => r[3])),
    commit: stats(rows.map(r => r[4])),
    afterResponse: stats(rows.map(r => r[5] - r[2])),
    slowest: runs.map((run, index) => {
      const peak = run.reduce((a, b) => a[5] >= b[5] ? a : b);
      return { sweep: index + 1, page: run.indexOf(peak) + 1, visible: peak[5], catalog: peak[1] };
    }),
  };
}

export function compareHistory(batches) {
  let counts;
  const before = [], after = [], byBatch = [];
  for (const records of batches) {
    const pages = records.at(-1)?.verifiedPages;
    if (!Number.isSafeInteger(pages) || pages < 3) throw Error('Missing page parity check');
    const runs = { before: [], after: [] };
    for (const { lead, variant, rows, requests } of records) {
      if (lead !== 0) continue;
      if (!Object.hasOwn(runs, variant) || !Array.isArray(rows) ||
          rows.length !== pages - 1 || requests !== rows.length ||
          rows.some(r => !Array.isArray(r) || r.length !== 6 ||
            !r.every(x => Number.isSafeInteger(x) && x >= 0) || r[2] > r[5]) ||
          rows.at(-1)[0] !== 0) throw Error('Invalid or incomplete demand sweep');
      const data = rows.slice(0, -1);
      counts ??= data.map(row => row[0]);
      if (data.length !== counts.length || data.some((r, i) => !r[0] || r[0] !== counts[i])) {
        throw Error('Page boundaries differ');
      }
      runs[variant].push(data);
    }
    if (!runs.before.length || runs.before.length !== runs.after.length) throw Error('Unbalanced batch');
    before.push(...runs.before);
    after.push(...runs.after);
    byBatch.push({ before: summarize(runs.before).visible, after: summarize(runs.after).visible });
  }
  if (!counts) throw Error('No demand samples');
  const perPage = counts.map((_, i) => {
    const median = runs => stats(runs.map(run => run[i][5])).median;
    return { page: i + 1, medianDelta: median(after) - median(before) };
  });
  return { before: summarize(before), after: summarize(after), byBatch, perPage };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const batches = process.argv.slice(2).map(path =>
    readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)));
  console.log(JSON.stringify(compareHistory(batches), null, 2));
}
