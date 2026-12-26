import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollScheduledTasks } from '../src/renderer/bridge/scheduledPolling';
import { agentTranscriptLoader } from '../src/renderer/bridge/runtimeCenterState';
import { localAppLogFormatter } from '../src/renderer/bridge/localAppRefresh';
import type { LocalAppLog } from '../src/shared/localApps';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test('slow workspaces publish before another quiet poll, even across the 15s boundary', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started: boolean[] = [];
  const results: string[][] = [];
  const poll = pollScheduledTasks(async quiet => {
    started.push(quiet);
    results.push(await Promise.all([Promise.resolve('quick'), new Promise<string>(resolve => setTimeout(() => resolve('slow'), 20_000))]));
  });
  t.mock.timers.tick(19_999);
  await settle();
  assert.deepEqual(started, [false]);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(results, [['quick', 'slow']]);
  t.mock.timers.tick(15_000);
  assert.deepEqual(started, [false, true]);
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(results.length, 2);
  poll.stop();
  t.mock.timers.tick(60_000);
  assert.equal(started.length, 2);
});

test('explicit refresh takes over the schedule and disposal prevents late rescheduling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads: { quiet: boolean; release: () => void }[] = [];
  const poll = pollScheduledTasks(quiet => new Promise<void>(release => { reads.push({ quiet, release }); }));
  const manual = poll.refresh();
  reads[0]!.release();
  await settle();
  t.mock.timers.tick(45_000);
  assert.equal(reads.length, 2);
  reads[1]!.release();
  await manual;
  t.mock.timers.tick(15_000);
  assert.deepEqual(reads.map(r => r.quiet), [false, false, true]);
  poll.stop();
  reads[2]!.release();
  await settle();
  t.mock.timers.tick(45_000);
  assert.equal(reads.length, 3);
});

test('agent inspector deduplicates only outstanding reads of the same session and agent', async () => {
  const calls: string[] = [];
  const load = agentTranscriptLoader(async (session, agent) => { calls.push(session + agent); });
  const first = load('s1', 'a1');
  assert.equal(first, load('s1', 'a1'));
  await Promise.all([first, load('s2', 'a1'), load('s1', 'a2')]);
  await load('s1', 'a1');
  assert.deepEqual(calls, ['s1a1', 's2a1', 's1a2', 's1a1']);
  let attempts = 0;
  const retry = agentTranscriptLoader(async () => { if (!attempts++) throw new Error('offline'); });
  await assert.rejects(retry('s1', 'a1'), /offline/);
  await retry('s1', 'a1');
});

test('log formatting only revisits new objects and preserves locale, time zone and embedded line breaks', () => {
  let formatted = 0;
  const line = (sequence: number, runId = 'run'): LocalAppLog => ({
    get time() { ++formatted; return 0; }, runId, sequence, process: 'server', text: runId + '\n' + sequence, stream: 'stdout',
  });
  const lines = Array.from({ length: 500 }, (_, i) => line(i));
  const format = localAppLogFormatter('en-US', 'UTC');
  lines.map(format);
  const window = [...lines.slice(1), line(500)];
  const text = window.map(format).join('\n');
  assert.equal(formatted, 501);
  const expectedTime = new Date(0).toLocaleTimeString('en-US', { timeZone: 'UTC' });
  assert.equal(text, window.map(row => '[' + expectedTime + '] server: ' + row.text).join('\n'));
  assert.match(format(line(1, 'other')), /other\n1/);
  assert.match(localAppLogFormatter('zh-CN', 'Asia/Shanghai')(lines[0]!), /08:00:00/);
});
