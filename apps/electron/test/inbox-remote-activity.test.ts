import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionGateway } from '../src/main/remoteControl/sessionGateway';
import { RemoteCommands } from '../src/main/remoteControl/remoteCommands';
import { FakeRuntime, SESSION_A, gatewayFixture, rpcCode } from './remote-session-helpers';
import type { AssistantActivityPage, AssistantActivityPreview } from '../src/shared/inbox';

const page: AssistantActivityPage = { items: [{ cursor: 11, resultUuids: [SESSION_A], kind: 'reply', at: 100 }], cursor: 11, baselineCursor: 0, hasMore: false };
type GatewayOptions = ConstructorParameters<typeof SessionGateway>[0];
function setup(options: Pick<GatewayOptions, 'activityPage' | 'activityPreview'>) {
  const f = gatewayFixture();
  const gateway = new SessionGateway({ runtimes: f.runtimes, policy: f.policy,
    commands: new RemoteCommands({ allowAlwaysAllow: () => false, echo: () => {}, clock: f.clock }),
    sessionInfo: async () => ({ title: 'Named conversation' }), ...options, clock: f.clock, diagnostics: () => {} });
  f.enable(SESSION_A);
  const runtime = f.runtimes.add(new FakeRuntime(SESSION_A));
  runtime.resume();
  return { f, gateway, runtime, call: (method: string, params: unknown) => gateway.handle(f.phone, method, params, f.channel),
    close: () => { gateway.dispose(); f.gateway.dispose(); } };
}

test('semantic activity pages require an authorized current session attachment', async () => {
  const calls: number[] = [];
  const h = setup({ activityPage: async (ref, after) => {
    assert.equal(ref.sessionId, SESSION_A);
    calls.push(after);
    return page;
  } });
  try {
    assert.equal(await rpcCode(h.call('session.activity', { session_id: SESSION_A, after: 10 })), 'invalid_params');
    assert.equal(calls.length, 0);
    await h.call('session.attach', { session_id: SESSION_A });
    assert.deepEqual(await h.call('session.activity', { session_id: SESSION_A, after: 10 }), page);
    assert.deepEqual(calls, [10]);
    assert.equal(await rpcCode(h.call('session.activity', { session_id: SESSION_A, after: -1 })), 'invalid_params');
    assert.equal(await rpcCode(h.call('session.activity', { session_id: SESSION_A, after: 1.5 })), 'invalid_params');
    assert.deepEqual(calls, [10]);
  } finally { h.close(); }
});

test('activity previews call only the exact preview provider with the authorized cursor', async () => {
  const expected: AssistantActivityPreview = {
    available: true, messages: [{ role: 'assistant', transcript_uuid: SESSION_A, blocks: [{ type: 'text', text: 'Result' }] }]
  };
  const h = setup({
    activityPage: async () => assert.fail('activity page requested for an exact preview'),
    activityPreview: async (ref, through) => {
      assert.equal(ref.sessionId, SESSION_A);
      assert.equal(through, 11);
      return expected;
    }
  });
  try {
    assert.equal(await rpcCode(h.call('session.activityPreview', { session_id: SESSION_A, through: 11 })), 'invalid_params');
    await h.call('session.attach', { session_id: SESSION_A });
    assert.deepEqual(await h.call('session.activityPreview', { session_id: SESSION_A, through: 11 }), expected);
    assert.equal(await rpcCode(h.call('session.activityPreview', { session_id: SESSION_A, through: 0 })), 'invalid_params');
  } finally { h.close(); }
});

test('an unavailable exact preview is returned without requesting source history', async () => {
  const h = setup({
    activityPage: async () => assert.fail('an unavailable preview must not fall back to activity history'),
    activityPreview: async () => ({ available: false, messages: [] })
  });
  try {
    await h.call('session.attach', { session_id: SESSION_A });
    assert.deepEqual(await h.call('session.activityPreview', { session_id: SESSION_A, through: 11 }), { available: false, messages: [] });
  } finally { h.close(); }
});

test('a delayed activity preview cannot outlive sharing withdrawal', async () => {
  let finish!: (value: AssistantActivityPreview) => void;
  const h = setup({ activityPreview: () => new Promise(resolve => { finish = resolve; }) });
  try {
    await h.call('session.attach', { session_id: SESSION_A });
    const pending = h.call('session.activityPreview', { session_id: SESSION_A, through: 11 });
    h.f.policy.setSessionEnabled({ projectPath: '/work/project-one', sessionId: SESSION_A }, false);
    finish({ available: true, messages: [] });
    assert.equal(await rpcCode(pending), 'not_approved');
  } finally { h.close(); }
});

test('a delayed activity response cannot outlive sharing withdrawal', async () => {
  let finish!: (value: AssistantActivityPage) => void;
  const h = setup({ activityPage: () => new Promise(resolve => { finish = resolve; }) });
  try {
    await h.call('session.attach', { session_id: SESSION_A });
    const pending = h.call('session.activity', { session_id: SESSION_A, after: 10 });
    h.f.policy.setSessionEnabled({ projectPath: '/work/project-one', sessionId: SESSION_A }, false);
    finish(page);
    assert.equal(await rpcCode(pending), 'not_approved');
  } finally { h.close(); }
});
