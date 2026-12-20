import assert from 'node:assert/strict';
import test from 'node:test';
import { SideChatSync } from '../src/renderer/bridge/sideChatSync';

test('A → B → A shares in-flight work and reuses the live stream until invalidation', () => {
  const sent: unknown[] = [];
  const sync = new SideChatSync(async (host, command) => sent.push([host, command]), () => assert.fail());
  sync.list('a');
  sync.list('a');
  sync.listed('a', ['1', '2']);
  sync.listed('a', ['1', '2']);
  sync.received('a', '1');
  sync.received('a', '2');
  sync.list('b');
  sync.listed('b', []);
  sync.list('a');
  assert.equal(sent.length, 4);
  sync.invalidate('a');
  sync.list('a');
  sync.listed('a', ['1']);
  assert.equal(sent.length, 6);
  assert.ok(sync.waiting('a', '1'));
  sync.clear();
});

test('snapshot IPC failures, timeout, and stale rejection after reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failures: string[] = [];
  const sync = new SideChatSync(async () => { throw Error('rejected'); }, host => failures.push(host));
  sync.listed('a', ['side']);
  await Promise.resolve();
  assert.deepEqual(failures, ['a']);
  sync.list('a');
  sync.reset('a');
  await Promise.resolve();
  assert.equal(failures.length, 1);
  sync.listed('a', ['side']);
  t.mock.timers.tick(15_001);
  await Promise.resolve();
  assert.equal(failures.length, 2);
  sync.clear();
});
