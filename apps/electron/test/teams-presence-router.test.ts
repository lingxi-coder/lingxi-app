import assert from 'node:assert/strict';
import test from 'node:test';
import { createPresenceRouter } from '../src/preload/presenceRouter';

test('seven batches use one IPC subscription with direct routing and exact teardown', () => {
  let attached = 0, detached = 0;
  let emit!: Parameters<Parameters<typeof createPresenceRouter>[0]>[0];
  const subscribe = createPresenceRouter(listener => {
    attached++;
    emit = listener;
    return () => { detached++; };
  });
  const received: number[] = [];
  const stops = Array.from({ length: 7 }, (_, i) => subscribe('lease' + i, () => received.push(i)));
  assert.equal(attached, 1);
  const send = (i: number) => emit({ leaseId: 'lease' + i, snapshot: { rows: [] } });
  stops.forEach((_, i) => send(i));
  assert.throws(() => subscribe('lease1', () => {}), /INVALID_INPUT/);
  stops[1]!(); stops[1]!(); send(1); send(100);
  assert.equal(detached, 0);
  assert.deepEqual(received, [0, 1, 2, 3, 4, 5, 6]);
  stops.forEach(stop => stop());
  assert.equal(detached, 1);
  subscribe('new', () => {})();
  assert.equal(attached, 2);
  assert.equal(detached, 2);
});
