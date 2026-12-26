import assert from 'node:assert/strict';
import test from 'node:test';
import { providerAccountPoll } from '../src/renderer/components/settings/pages/providerAccountPoll';

test('16-second account responses are published in order with one read in flight and no busy loop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let issued = 0, inFlight = 0, peak = 0;
  const visible: number[] = [];
  let loading = false;
  const poll = providerAccountPoll(() => new Promise<number>(resolve => {
    const id = ++issued;
    peak = Math.max(peak, ++inFlight);
    setTimeout(() => { --inFlight; resolve(id); }, 16_000);
  }), value => visible.push(value), () => assert.fail('unexpected rejection'), active => { loading = active; });
  poll.refresh();
  for (let second = 1; second <= 120; ++second) {
    t.mock.timers.tick(1_000);
    await Promise.resolve();
    if (second === 16) { assert.deepEqual(visible, [1]); assert.equal(loading, false); }
  }
  assert.equal(peak, 1);
  assert.equal(issued, 4);
  assert.deepEqual(visible, [1, 2, 3, 4]);
  poll.dispose();
  t.mock.timers.tick(30_000);
  assert.equal(issued, 4);
});

test('manual identity refresh coalesces, writes and page switches fence old reads', async () => {
  const jobs: ReturnType<typeof Promise.withResolvers<number>>[] = [];
  const visible: [number, boolean][] = [];
  const poll = providerAccountPoll(() => {
    const job = Promise.withResolvers<number>();
    jobs.push(job);
    return job.promise;
  }, (id, identity) => visible.push([id, identity]), () => assert.fail('stale rejection'));
  poll.refresh();
  poll.refresh(true);
  poll.refresh();
  assert.equal(jobs.length, 1);
  jobs[0].resolve(1);
  await Promise.resolve();
  assert.equal(jobs.length, 2);
  jobs[1].resolve(2);
  await Promise.resolve();
  poll.refresh();
  poll.pause();
  poll.resume(true);
  assert.equal(jobs.length, 3);
  jobs[2].resolve(3);
  await Promise.resolve();
  assert.equal(jobs.length, 4);
  jobs[3].resolve(4);
  await Promise.resolve();
  poll.refresh();
  poll.dispose();
  jobs[4].reject(new Error('closed'));
  await Promise.resolve();
  assert.deepEqual(visible, [[1, false], [2, true], [4, false]]);
});
