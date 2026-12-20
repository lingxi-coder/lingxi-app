import { withDesktopLocale } from './support/language';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composerGoalState, goalMessageObjective, goalRowObjective } from '../src/renderer/components/goalPresentation';
import { appendPendingUserPrompt, appendUserPrompt, acknowledgePromptDispatch, emptyConversation, reduceEvent } from '../src/renderer/bridge/conversation';
import type { RunItem } from '../src/renderer/model/runItem';
const user = (text: string, delivery?: 'pending' | 'failed'): RunItem => ({ type: 'narration', id: 'user', role: 'user', text, delivery });
const result = (output: string, isError = false): RunItem => ({ type: 'command', id: 'result', name: '/goal', output, isError });
test('goal presentation preserves multiline objectives and leaves control commands alone', () => {
  assert.equal(goalMessageObjective('/goal ship it\nwith tests'), 'ship it\nwith tests');
  for (const value of ['/goal', '/goal CLEAR', '/goal stop', '/review ship it']) assert.equal(goalMessageObjective(value), null);
});
test('Goal captions reuse parsed rows and distinguish display text from the original', () => {
  for (const [text, expected] of [['/goal ship', 'ship'], ['ordinary prompt', null]] as const) {
    let reads = 0;
    const row = { type: 'narration', id: 'user', role: 'user', get text() { reads++; return text; } } as const;
    assert.equal(goalRowObjective(row), expected);
    assert.equal(goalRowObjective(row), expected);
    assert.equal(reads, 1);
    assert.equal(goalRowObjective({ ...row, text: '/goal revised' }), 'revised');
  }
});
test('goal state follows delivery, rejection, replacement, and clearing', () => {
  assert.equal(composerGoalState([user('/goal ship', 'pending')]).active, false);
  assert.equal(composerGoalState([user('/goal ship', 'failed')]).active, false);
  assert.deepEqual(composerGoalState([user('/goal first'), user('/goal second')]), { active: true, objective: 'second' });
  assert.equal(composerGoalState([user('/goal ship'), result('Only available in trusted workspaces', true)]).active, false);
  assert.equal(composerGoalState([user('/goal ship'), result('Goal cleared: ship')]).active, false);
  for (const text of ['✔ Goal achieved (0s · 1 turn · 48 tokens)', "✘ Goal couldn't be achieved (0s · 1 turn · 48 tokens)"]) {
    assert.equal(composerGoalState([user('/goal ship'), { type: 'narration', id: 'notice', role: 'assistant', text }]).active, false);
  }
  assert.equal(composerGoalState([result('Goal active: ship (2 turns)\nLast check: Still working')]).objective, 'ship');
});

test('Goal projection follows streamed notices, retraction, and a pending replacement', () => {
  let state = appendUserPrompt(emptyConversation(), '/goal ship');
  const active = composerGoalState(state.items);
  state = reduceEvent(state, { type: 'text_delta', text: '✔ Goal achie' });
  assert.strictEqual(composerGoalState(state.items), active);
  state = reduceEvent(state, { type: 'text_delta', text: 'ved (1s · 1 turn · 20 tokens)' });
  assert.equal(composerGoalState(state.items).active, false);
  state = reduceEvent(state, { type: 'message_identity', message_id: 'attempt' });
  state = reduceEvent(state, { type: 'message_retracted', message_id: 'attempt' });
  assert.deepEqual(composerGoalState(state.items), { active: true, objective: 'ship' });
  state = appendPendingUserPrompt(state, '/goal confirm');
  assert.equal(composerGoalState(state.items).objective, 'ship');
  state = acknowledgePromptDispatch(state, state.items.at(-1));
  assert.deepEqual(composerGoalState(state.items), { active: true, objective: 'confirm' });
});

test('goal toolbar orders delete, pause or resume, and expand; cancellation disables mutations', async ({ mock }) => {
  const React = await import('react');
  (globalThis as { React?: typeof React }).React = React;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { GoalStatus } = await import('../src/renderer/components/GoalStatus');
  const { Theme } = await import('../src/renderer/theme/ThemeContext');
  const { tokens } = await import('../src/renderer/theme/tokens');
  mock.method(Date, 'now', () => 39_000);
  const render = (running: boolean, cancelling = false) => withDesktopLocale('en', () => renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(false) }, React.createElement(GoalStatus, {
    objective: 'Ship the desktop', disabled: false, running, cancelling, turnStartedAt: 0,
    onClear: async () => {}, onPause: async () => {}, onResume: async () => {},
  }))));
  const active = render(true);
  assert.match(active, /Clear goal[\s\S]*Pause goal[\s\S]*Expand goal/);
  assert.match(active, />Pursuing goal<\/span>/);
  assert.match(active, /role="timer"[^>]*>39s<\/span>/);
  assert.match(render(false), /Resume goal/);
  assert.doesNotMatch(render(false), /role="timer"/);
  const cancelling = render(true, true);
  assert.match(cancelling, /Pausing goal/);
  assert.equal((cancelling.match(/disabled=""/g) ?? []).length, 2);
});

test('Goal status requires an existing nonempty objective in this conversation', () => {
  for (const items of [[], [user('/goal')], [result('Goal set: ')], [result('Goal active:  ')],
    [user('/goal do it'), result('No goal set')], [user('/goal do it'), user('/goal clear')]]) {
    assert.deepEqual(composerGoalState(items), { active: false, objective: '' });
  }
  const paused = reduceEvent(appendUserPrompt(emptyConversation(), '/goal ship'), {
    type: 'turn_ended', outcome: { type: 'cancelled' },
  } as any);
  assert.deepEqual(composerGoalState(paused.items), { active: true, objective: 'ship' });
});
