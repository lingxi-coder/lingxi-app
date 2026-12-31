import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { AssistantActions, ResponseReactionScope } from '../../../packages/chat-ui/AssistantActions';
import { isResponseReaction, type ResponseReaction } from '../../../packages/chat-ui/responseReaction';
import { responseTime, submitResponseReaction } from '../src/chat/responseFeedback';
import { TranscriptView } from '../src/remote/Transcript';
import { finalAssistantIds, type RunItem } from '../src/remote/reuse';
import { TranscriptBuilder } from '../src/remote/sessionModel';
import { Mounted } from './support/render';

const { act, create } = createRequire(import.meta.url)('react-test-renderer');

test('one feedback menu per reply, keyboard labels, change, undo and virtual row remount', async () => {
  const events: ResponseReaction[] = [];
  const copies: string[] = [];
  const row = (id: string, session = 'chat') => createElement(ResponseReactionScope, {
    key: session,
    children: createElement(AssistantActions, {
      locale: 'en', messageKey: id, text: '**Hello**\nworld', time: '9:19 PM',
      onFeedback: value => events.push(value), copy: async value => { copies.push(value); },
    }),
  });
  let tree: any;
  act(() => { tree = create(row('private-message-id')); });
  const buttons = () => tree.root.findAllByType('button');
  const click = async (i: number) => { await act(async () => { await buttons()[i].props.onClick(); }); };
  try {
    assert.deepEqual(buttons().map((item: any) => item.props['aria-label']), ['Copy', 'Rate response', 'Read aloud', 'More']);
    assert.equal(tree.root.findByType('time').children[0], '9:19 PM');
    await click(0);
    await click(3);
    await click(4);
    assert.deepEqual(copies, ['**Hello**\nworld', 'Hello\nworld']);
    await click(1);
    const choices = () => tree.root.findAllByProps({ role: 'menuitemcheckbox' });
    assert.deepEqual(choices().map((item: any) => item.children[1]), ['Good response', 'Bad response']);
    assert.equal(events.length, 0);
    act(() => choices()[0].props.onClick());
    assert.equal(choices().length, 0);
    act(() => tree.update(row('another-private-message')));
    await click(1);
    assert.deepEqual(choices().map((item: any) => item.props['aria-checked']), [false, false]);
    act(() => tree.update(row('private-message-id')));
    await click(1);
    assert.equal(choices()[0].props['aria-checked'], true);
    act(() => choices()[1].props.onClick());
    await click(1);
    act(() => choices()[1].props.onClick());
    assert.deepEqual(events.map(e => [e.rating, e.revision]), [['good', 1], ['bad', 2], ['none', 3]]);
    assert.ok(events.every(isResponseReaction));
    assert.equal(new Set(events.map(e => e.response_id)).size, 1);
    assert.doesNotMatch(JSON.stringify(events), /private|Hello|world/);
    act(() => tree.update(row('private-message-id', 'another-session')));
    await click(1);
    act(() => choices()[0].props.onClick());
    assert.notEqual(events[3]?.response_id, events[0]?.response_id);
    assert.equal(events[3]?.revision, 1);
  } finally { act(() => tree.unmount()); }
});

test('Web sends only an authenticated rating and checks the same owner after token refresh', async t => {
  const reaction: ResponseReaction = { response_id: crypto.randomUUID(), revision: 1, rating: 'bad' };
  const user = { uid: 'owner', getIdToken: async () => 'token' };
  const send = t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/v1/telemetry/reaction');
    assert.deepEqual(JSON.parse(String(init.body)), { ...reaction, platform: 'web' });
    assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer token');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.referrerPolicy, 'no-referrer');
    return Response.json({ accepted: 1 });
  });
  await submitResponseReaction(user.uid, reaction, () => null);
  await submitResponseReaction(user.uid, reaction, () => ({ ...user, isAnonymous: true }));
  await submitResponseReaction('wrong-user', reaction, () => user);
  await submitResponseReaction(user.uid, reaction, () => ({ ...user }));
  await submitResponseReaction(user.uid, { ...reaction, text: 'no' } as ResponseReaction, () => user);
  assert.equal(send.mock.callCount(), 0);
  await submitResponseReaction(user.uid, reaction, () => user);
  assert.equal(send.mock.callCount(), 1);
});

test('remote timeline omits controls on user, synthetic and in-progress messages', async () => {
  const builder = new TranscriptBuilder([
    { role: 'user', blocks: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'all provider accounts are unavailable: []; earliest recovery (unix ms): None' }] },
  ]);
  builder.apply({ type: 'event', event: { type: 'text_delta', text: 'This is a reply' } });
  const render = (running: boolean) => createElement(TranscriptView, {
    locale: 'zh', transcript: builder.snapshot(), running, deviceName: 'Test', fetchImage: async () => '',
  });
  const view = await Mounted.create(render(true));
  try {
    assert.equal(view.texts('.assistant-actions').length, 0);
    await view.update(render(false));
    assert.equal(view.texts('.assistant-actions').length, 1);
    assert.match(view.markup, /aria-label="评价回答"/u);
    assert.equal(responseTime(undefined, 'en'), undefined);
    assert.equal(responseTime(NaN, 'zh'), undefined);
    assert.equal(responseTime(new Date(2026, 11, 1, 21, 19).getTime(), 'en'), '9:19 PM');
  } finally { await view.unmount(); }
});

test('remote actions wait for the turn to end while earlier replies remain actionable', async () => {
  const builder = new TranscriptBuilder([
    { role: 'user', blocks: [{ type: 'text', text: 'First question' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'Checking' }] },
    { role: 'assistant', sent_at_ms: new Date(2026, 7, 26, 21, 19).getTime(), blocks: [{ type: 'text', text: 'First answer' }] },
    { role: 'user', blocks: [{ type: 'text', text: 'Next question' }] },
  ]);
  const render = (running: boolean) => createElement(TranscriptView, {
    locale: 'en', transcript: builder.snapshot(), running, deviceName: 'Test', fetchImage: async () => '',
  });
  builder.apply({ type: 'event', event: { type: 'text_delta', text: 'Working' } });
  builder.apply({ type: 'event', event: { type: 'message_complete' } });
  const view = await Mounted.create(render(true));
  try {
    assert.deepEqual(view.texts('.assistant-actions'), ['9:19 PM']);
    builder.apply({ type: 'event', event: { type: 'thinking_delta', thinking: 'internal' } });
    await view.update(render(false));
    assert.deepEqual(view.texts('.assistant-actions'), ['9:19 PM'], 'hidden reasoning cannot promote progress text');
    builder.apply({ type: 'event', event: { type: 'text_delta', text: 'Second answer' } });
    await view.update(render(true));
    assert.deepEqual(view.texts('.assistant-actions'), ['9:19 PM']);
    await view.update(render(false));
    assert.equal(view.texts('.assistant-actions').length, 2);
  } finally { await view.unmount(); }
});

test('injected instructions and trailing tools never turn progress into a reply', () => {
  const answer = (id: string) => ({ type: 'narration', id, text: id, role: 'assistant' } as const);
  const items: RunItem[] = [
    answer('progress'),
    { type: 'narration', id: 'skill', role: 'user', text: 'instructions', skillName: 'review' },
    answer('first'),
    { ...answer('wakeup'), loopWakeupStreak: 0 },
    answer('pre-tool'),
    { type: 'tool', id: 'tool', tool: 'Read', status: 'done', view: { verb: 'generic', title: 'Read', label: 'Read' } },
    { type: 'meta', id: 'end', dur: '', tokens: '' },
    answer('second'),
    { ...answer('notice'), notice: true },
    { type: 'meta', id: 'footer', dur: '', tokens: '' },
    answer('live'),
  ];
  assert.equal(finalAssistantIds(items.slice(0, 2), false).size, 0);
  assert.deepEqual([...finalAssistantIds(items, true)], ['first', 'second']);
  assert.deepEqual([...finalAssistantIds(items, false)], ['first', 'second', 'live']);
});

test('snapshot replay never labels a historical reply with the current time', () => {
  const stored = 1710012345678;
  const replay = TranscriptBuilder.from([
    { role: 'assistant', sent_at_ms: stored, blocks: [{ type: 'text', text: 'saved' }] },
  ], [{ seq: 1, record: { type: 'event', event: { type: 'text_delta', text: 'replayed' } } }]);
  const times = replay.snapshot().conversation.items.map(row => row.type === 'narration' && row.sentAt);
  assert.deepEqual(times, [stored, undefined]);
});
