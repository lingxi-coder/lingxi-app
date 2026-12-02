import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheReadShare, reportCoverage, usageCsv, usagePeriod } from '../../../packages/usage/model.ts';

test('date and provider filters use the same official rows for the chart, table, totals and export', () => {
  const now = Date.UTC(2026, 11, 2, 10);
  const a = { day: '2026-12-02', provider: 'openai', input: 100, output: 20, cacheRead: 40, cacheWrite: null };
  const b = {
    day: '2026-12-02',
    provider: 'anthropic',
    input: 200,
    output: 50,
    cacheRead: 100,
    cacheWrite: 60,
  };
  const rows = [
    a,
    b,
    { ...b, day: '2026-11-15' },
    { ...a, provider: 'gemini', input: null, cacheRead: null, output: 14 },
  ];
  const seven = usagePeriod(rows, 'anthropic', 7, now);
  assert.deepEqual(seven.details, [b]);
  assert.deepEqual(seven.days.at(-1)!.bars, [40, 100, 60, 50]);
  assert.equal(cacheReadShare(seven.total), 0.5);
  const all = usagePeriod(rows, '', 7, now);
  assert.equal(all.total.cacheWrite, null);
  assert.equal(all.total.input, null);
  assert.equal(all.total.output, 84);
  assert.equal(cacheReadShare(all.total), null);
  assert.equal(
    all.days.at(-1)!.bars.reduce((a, b) => a + b, 0),
    384,
  );
  assert.equal(usagePeriod(rows, 'anthropic', 30, now).total.cacheWrite, 120);
  assert.match(usageCsv(seven.details), /"2026-12-02","anthropic","200","50","100","60",50\.00/);
  assert.equal(usagePeriod(rows, 'no-key', 7, now).details.length, 0);
});

test('a legacy report retains its original UTC coverage when opened weeks later', () => {
  const observedAt = Date.UTC(2026, 10, 24, 12);
  const report = {state:'available' as const, observedAt, days:[{day:'2026-11-24',provider:'openai',input:240,output:15,cacheRead:100,cacheWrite:null}]};
  const range = reportCoverage(report);
  assert.equal(range.from, Date.UTC(2026, 9, 26));
  assert.equal(usagePeriod(report.days, 'openai', 7, range.until - 1).details.length, 1);
  assert.deepEqual(reportCoverage({...report, coveredFrom:1, coveredUntil:2}), {from:1,until:2});
});
