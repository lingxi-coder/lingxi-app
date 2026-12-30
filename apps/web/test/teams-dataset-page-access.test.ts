import assert from 'node:assert/strict';
import { createElement } from 'react';
import type { TeamsApi } from '../../../packages/teams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { hostNode, reactTestRenderer, scenario, withDom } from './support/workspacePage';

const { DatasetPageCard } = loadTeamsModule<typeof import('../../../packages/teams/DatasetPage')>('DatasetPage');
const { create, act } = reactTestRenderer();

for (const failure of ['revoked', 'invalid-verification', 'missing-title']) scenario(
  `dataset page uses mount and verify only and closes on ${failure}`, async context => {
  withDom(context);
  const tab = new EventTarget(), calls: string[] = [];
  let tick: (() => void) | undefined, revoked = false;
  Object.assign(document, { hidden: false, addEventListener: tab.addEventListener.bind(tab), removeEventListener: tab.removeEventListener.bind(tab) });
  Object.assign(window, {
    setInterval(fn: () => void, ms: number) { assert.equal(ms, 15000); tick = fn; return 1; },
    clearInterval() { tick = undefined; },
  });
  const api: Pick<TeamsApi, 'datasets'> = {
    async datasets<T>(input: Record<string, unknown>) {
      const { action, session } = input.request as { action: string; session?: string };
      calls.push(action);
      if (action === 'mount') {
        return { session: 'session', png: 'abc', accessibility: [], approvals: [], ...(failure !== 'missing-title' && { title: 'Orders' }) } as T;
      }
      if (action === 'close') {
        assert.equal(session, 'session');
        return { closed: true } as T;
      }
      assert.equal(action, 'verify');
      if (revoked && failure === 'revoked') throw new Error('DATA_ACCESS_REQUIRED');
      return (revoked ? {} : { verified: true }) as T;
    },
  };
  let tree: ReturnType<typeof create>;
  await act(async () => {
    tree = create(createElement(DatasetPageCard, { api, reference: { kind: 'pageVersion', page: 'orders', version: 'a'.repeat(64) },
      locale: 'en' }), { createNodeMock: hostNode });
  });
  context.after(async () => { await act(async () => tree.unmount()); });
  await act(async () => tree.root.findAllByType('button')[0].props.onClick());
  if (failure === 'missing-title') {
    assert.deepEqual(calls, ['mount', 'close']);
    assert.equal(tree.root.findAllByType('img').length, 0);
    assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 1);
    assert.equal(tick, undefined);
    return;
  }
  const opening = ['mount'];
  assert.deepEqual(calls, opening);
  assert.equal(tree.root.findByType('img').props.alt, 'Orders');
  assert.ok(tick);
  await act(async () => { Object.assign(document, { hidden: true }); tick!(); });
  assert.deepEqual(calls, opening);
  await act(async () => { Object.assign(document, { hidden: false }); tab.dispatchEvent(new Event('visibilitychange')); });
  for (let i = 0; i < 3; i++) await act(async () => tick!());
  assert.deepEqual(calls, [...opening, ...Array(4).fill('verify')]);
  revoked = true;
  await act(async () => tick!());
  assert.deepEqual(calls, [...opening, ...Array(5).fill('verify'), 'close']);
  assert.equal(tree.root.findAllByType('img').length, 0);
  assert.equal(tick, undefined);
});
