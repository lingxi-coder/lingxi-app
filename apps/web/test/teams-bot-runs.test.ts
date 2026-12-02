import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import type { TeamTaskView } from '../../../packages/teams/execution';
import type { MessageCommand } from '../../../packages/teams/messages';
import { FakeTeams } from './support/fakeTeams';
import { loadTeamsModule } from './support/loadTeamsModule';
import { reactTestRenderer } from './support/workspacePage';

const { useTeamTasks } = loadTeamsModule<typeof import('../../../packages/teams/bot-runs')>('bot-runs');
const { create, act } = reactTestRenderer();
const scope = { teamId: 'team-test', generation: 1 }, conversationId = 'test-chat';
const task = (state: TeamTaskView['state'], taskId = 'task-0001'): TeamTaskView => ({
  taskId, conversationId, state, sharedBotId: 'assistant-fixture', requester: { uid: 'alice', generation: 1 },
  createdAt: 1, deadline: 60_000, epoch: 1, activeSpentMs: 0,
});

function service(read: () => TeamTaskView[] | Promise<TeamTaskView[]>) {
  const fake = new FakeTeams();
  fake.messages = async <T>(command: MessageCommand) => {
    fake.commands.push(command);
    return { tasks: await read() } as T;
  };
  return fake;
}

async function mount(t: TestContext, fake: FakeTeams) {
  let value!: ReturnType<typeof useTeamTasks>;
  function Probe({ source }: { source: FakeTeams }) {
    value = useTeamTasks(source.api, scope, conversationId);
    return null;
  }
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(createElement(Probe, { source: fake })); });
  t.after(() => act(() => tree.unmount()));
  return {
    current: () => value,
    switchTo: (next: FakeTeams) => act(async () => { tree.update(createElement(Probe, { source: next })); }),
  };
}

test('idle task lists wait for the fallback, use relevant signals, and keep one-second active updates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let tasks: TeamTaskView[] = [];
  const fake = service(() => tasks), probe = await mount(t, fake);
  assert.deepEqual(fake.commands.map(command => command.action), ['listTasks']);
  await act(async () => t.mock.timers.tick(29_999));
  assert.equal(fake.commands.length, 1);
  await act(async () => t.mock.timers.tick(1));
  assert.equal(fake.commands.length, 2, 'a missed signal is still caught by the idle fallback');

  tasks = [task('running')];
  await act(async () => fake.signal({ conversationId: 'different-chat' }));
  assert.equal(fake.commands.length, 2);
  await act(async () => fake.signal({ bots: true }));
  assert.equal(fake.commands.length, 3);
  assert.equal(probe.current().tasks[0]?.state, 'running');
  tasks = [task('completed')];
  await act(async () => t.mock.timers.tick(999));
  assert.equal(fake.commands.length, 3);
  await act(async () => t.mock.timers.tick(1));
  assert.equal(probe.current().tasks[0]?.state, 'completed');
  await act(async () => t.mock.timers.tick(1_000));
  assert.equal(fake.commands.length, 4, 'completed tasks return to the idle cadence');
});

test('task invalidations received during a request coalesce into one follow-up', async t => {
  let resolve!: (value: TeamTaskView[]) => void;
  const pending = new Promise<TeamTaskView[]>(done => { resolve = done; });
  let reads = 0;
  const fake = service(() => ++reads === 1 ? pending : [task('waiting')]);
  const probe = await mount(t, fake);
  await act(async () => {
    fake.signal({ conversationId });
    fake.signal({ bots: true });
    probe.current().refresh();
  });
  assert.equal(reads, 1);
  await act(async () => resolve([]));
  assert.equal(reads, 2);
  assert.equal(probe.current().tasks[0]?.state, 'waiting');
});

test('hidden panes pause fallback and an account switch drops both old rows and the old pending reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'document', descriptor); else Reflect.deleteProperty(globalThis, 'document'); });
  const visibility = (state: string) => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); };

  let resolve!: (value: TeamTaskView[]) => void;
  const pending = new Promise<TeamTaskView[]>(done => { resolve = done; });
  let reads = 0;
  const previous = service(() => ++reads === 1 ? [task('running', 'previous-task')] : pending);
  const probe = await mount(t, previous);
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(reads, 0);
  await act(async () => visibility('visible'));
  assert.equal(probe.current().tasks[0]?.taskId, 'previous-task');
  await act(async () => { visibility('hidden'); previous.signal({ bots: true }); t.mock.timers.tick(60_000); });
  assert.equal(reads, 1);
  await act(async () => visibility('visible'));
  assert.equal(reads, 2);

  const current = service(() => [task('completed', 'current-task')]);
  await probe.switchTo(current);
  assert.equal(previous.signals.size, 0);
  await act(async () => resolve([task('completed', 'late-previous-task')]));
  assert.deepEqual(probe.current().tasks.map(row => row.taskId), ['current-task']);
});
