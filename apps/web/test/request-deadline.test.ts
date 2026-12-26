import assert from 'node:assert/strict';
import test from 'node:test';
import { requestDeadline } from '../src/utils/requestDeadline';

test('a stalled token request and a stalled body both respect the deadline', async () => {
  for (const phase of ['token', 'body']) {
    let signal!: AbortSignal;
    const pending = requestDeadline(async active => {
      signal = active;
      if (phase === 'body') await Promise.resolve();
      return new Promise<never>(() => {});
    }, undefined, 10);
    await assert.rejects(pending, {name:'TimeoutError'});
    assert.equal(signal.aborted, true);
    assert.equal(await requestDeadline(async () => 'retried'), 'retried');
  }
});

test('unmount cancels active work and cancelled requests never start', async () => {
  const owner = new AbortController();
  const pending = requestDeadline(() => new Promise<never>(() => {}), owner.signal);
  owner.abort();
  await assert.rejects(pending, {name:'AbortError'});
  await assert.rejects(requestDeadline(async () => assert.fail('stale request'), owner.signal), {name:'AbortError'});
});

import { friendsTransport } from '../../../packages/teams/friends';
import { servicesTransport } from '../../../packages/teams/hosted-service';

test('friends and services share a single 20 second deadline across token, fetch and response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const kind of ['friend', 'service']) {
    for (const phase of ['token', 'body']) {
      let grant!: (value: string) => void, sent = 0;
      const token = () => new Promise<string>(resolve => { grant = resolve; });
      const fetcher = async () => {
        sent++;
        return { json: () => new Promise(() => {}) } as Response;
      };
      const pending = kind === 'friend' ? friendsTransport('', token, fetcher)('/profile')
        : servicesTransport('', token, fetcher)({ action: 'listServices' });
      t.mock.timers.tick(15_000);
      if (phase === 'body') {
        grant('test-token');
        await Promise.resolve();
        await Promise.resolve();
      }
      t.mock.timers.tick(5000);
      await assert.rejects(pending, { name: 'TimeoutError' });
      grant('late');
      await Promise.resolve();
      assert.equal(sent, phase === 'token' ? 0 : 1);
    }
  }
  const controller = new AbortController();
  let grant!: (value: string) => void;
  const search = friendsTransport('', () => new Promise(resolve => { grant = resolve; }), () => assert.fail('late fetch'));
  const pending = search('', { action: 'searchHandles', query: 'a' }, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  grant('late');
  await Promise.resolve();
});
