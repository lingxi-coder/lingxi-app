import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationRun } from '../src/renderer/audio/dictationRun';

test('cancelling before retain acknowledges releases the late lease exactly once', async () => {
  const pending = Promise.withResolvers<void>();
  const events: string[] = [];
  const run = new DictationRun({
    async audioRetainFlow(_, id, retain) {
      events.push((retain ? 'retain:' : 'release:') + id);
      if (retain) await pending.promise;
    },
    async audioCancel() { events.push('cancel'); },
  }, 'chat');
  const started = run.retain();
  run.cancel();
  pending.resolve();
  await started;
  run.release();
  assert.deepEqual(events, ['retain:' + run.lease!.leaseId, 'release:' + run.lease!.leaseId]);
});

for (const failure of ['reject', 'stall'] as const) {
  test('a ' + failure + ' during cleanup cannot alter a newer recording', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stalled = Promise.withResolvers<void>();
    const events: string[] = [];
    let active: string | undefined;
    const host = {
      async audioRetainFlow(_: string, id: string, retain: boolean) {
        if (retain) { active = id; return; }
        events.push('release:' + id);
        if (active === id) active = undefined;
        if (events.length !== 2) return;
        if (failure === 'reject') throw new Error('release failed');
        await stalled.promise;
      },
      async audioCancel() { events.push('cancel'); },
    };
    const first = new DictationRun(host, 'chat');
    const second = new DictationRun(host, 'chat');
    await first.retain();
    first.cancel();
    first.release();
    await second.retain();
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    const release = 'release:' + first.lease!.leaseId;
    assert.deepEqual(events, ['cancel', release, release]);
    stalled.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active, second.lease!.leaseId);
    second.release();
    assert.equal(active, undefined);
  });
}
