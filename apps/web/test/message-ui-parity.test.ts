import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import test from 'node:test';
import { TranscriptView } from '../src/remote/Transcript';
import { TranscriptBuilder } from '../src/remote/sessionModel';
import { messageUIData } from './fixtures/message-ui-data';
import { Mounted } from './support/render';
const element = (mode = 'running', count = 3) => createElement(TranscriptView, { locale: 'en', transcript: messageUIData(mode, count), running: false, deviceName: 'Test', fetchImage: async () => '' });
test('adjacent agents collapse into one stable summary with at most three avatars', async () => {
  const view = await Mounted.create(element());
  try {
    assert.equal(view.texts('.rc-agent-group button').length, 1);
    assert.match(view.texts('.rc-agent-group button')[0]!, /Claude 319 oracle.*Autocompact core.*started working/);
    await view.click(view.texts('.rc-agent-group button')[0]!);
    assert.equal(view.texts('.rc-agent-member summary').length, 3);
    await view.update(element('done', 6));
    assert.equal(view.texts('.rc-agent-member summary').length, 6, 'updates preserve expansion');
    assert.match(view.texts('.rc-agent-group button')[0]!, /\+3.*finished/);
    assert.equal((view.markup.match(/className="rc-agent-avatar"/g) ?? []).length, 9);
  } finally { await view.unmount(); }
});
test('task coordination stays collapsed while running and preserves individual failures', async () => {
  const view = await Mounted.create(element('mixed'));
  try {
    const summary = view.texts('button').find(text => text.includes('Task coordination'))!;
    assert.equal(summary, 'Task coordination Running›');
    assert.equal(view.texts('.rc-tool').length, 2);
    await view.click(summary);
    assert.equal(view.texts('.rc-tool').length, 6);
    assert.match(view.markup, /rc-danger/);
    assert.match(view.texts('.rc-agent-group button')[0]!, /Report withheld/);
    assert.doesNotMatch(view.texts('.rc-agent-group button')[0]!, /finished/);
  } finally { await view.unmount(); }
});
test('roster refreshes preserve first-seen order and fallback anchors', () => {
  const builder = new TranscriptBuilder(); const agents = messageUIData().agents!;
  builder.apply({ type: 'event', event: { type: 'session_agent_list', session_id: 's', agents: [...agents] } });
  const first = builder.snapshot();
  builder.apply({ type: 'event', event: { type: 'session_agent_list', session_id: 's', agents: [...agents].reverse() } });
  assert.deepEqual(builder.snapshot().agents?.map(agent => agent.agent_id), first.agents?.map(agent => agent.agent_id));
  assert.deepEqual([...builder.snapshot().agentAnchors!], [...first.agentAnchors!]);
});

test('LocalApp gets an application icon and an adjacent, readable summary', async () => {
  const view = await Mounted.create(element());
  try {
    assert.match(view.markup, /data-tool-icon="local-app"/);
    assert.ok(view.texts('.rc-tool-title').some(text => text.startsWith('Local app 全家人的终身学习空间')));
  } finally { await view.unmount(); }
});

test('the remote transcript skips cost footers that would show zero dollars', async () => {
  const builder = new TranscriptBuilder();
  const addTurn = (total_usd: number, formatted: string) => builder.apply({
    type: 'event',
    event: {
      type: 'turn_ended', outcome: { type: 'end_turn' },
      cost: { total_usd, formatted, input_tokens: 10, output_tokens: 2, api_calls: 1, session_duration_secs: 3, by_account: [] },
    },
  });
  addTurn(0, '$0.0000');
  addTurn(0.00001, '$0.0000');
  addTurn(0.0123, '$0.0123');
  const view = await Mounted.create(createElement(TranscriptView, {
    locale: 'en', transcript: builder.snapshot(), running: false, deviceName: 'Test', fetchImage: async () => '',
  }));
  try {
    assert.deepEqual(view.texts('.rc-meta'), ['$0.0123']);
  } finally { await view.unmount(); }
});

test('an older Desktop provider diagnostic is shown as an actionable notice on Web', async () => {
  const diagnostic = 'all provider accounts are unavailable: []; earliest recovery (unix ms): None';
  const transcript = new TranscriptBuilder([
    { role: 'assistant', blocks: [{ type: 'text', text: diagnostic }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'The provider recovered.' }] },
  ]).snapshot();
  const view = await Mounted.create(createElement(TranscriptView, {
    locale: 'en', transcript, running: false, deviceName: 'Test', fetchImage: async () => '',
  }));
  try {
    assert.match(view.texts('.rc-danger')[0]!, /Check the LLM provider settings on the computer/);
    assert.doesNotMatch(view.markup, /earliest recovery/);
    assert.deepEqual(view.texts('.rc-assistant'), ['The provider recovered.']);
  } finally { await view.unmount(); }
});

test('compaction animates and shows elapsed time only while active', async () => {
  const builder = new TranscriptBuilder();
  builder.apply({ type: 'event', event: { type: 'compaction_status', phase: 'preparing' } });
  const render = () => createElement(TranscriptView, {
    locale: 'en', transcript: builder.snapshot(), running: true, deviceName: 'Test', fetchImage: async () => '',
  });
  const view = await Mounted.create(render());
  try {
    assert.deepEqual(view.texts('.rc-compaction-sweep'), ['Compacting context']);
    assert.match(view.texts('.rc-compaction-elapsed')[0]!, /^\d+s$/);
    builder.apply({ type: 'event', event: { type: 'compaction_status', phase: 'complete' } });
    await view.update(render());
    assert.deepEqual(view.texts('.rc-note'), ['Context automatically compacted']);
    assert.equal(view.texts('.rc-compaction-sweep').length, 0);
    assert.equal(view.texts('.rc-compaction-elapsed').length, 0);
  } finally { await view.unmount(); }
});

test('Computer captures are open by default and remain collapsible when the live result arrives', async () => {
  const builder = new TranscriptBuilder();
  const tool = { id: 'capture', tool: 'computer' };
  builder.apply({ type: 'event', event: { ...tool, type: 'tool_use_started', input_json: '{}',
    header: { verb: 'generic', label: 'computer', title: 'Screenshot' } } });
  const render = () => createElement(TranscriptView, { locale: 'en', transcript: builder.snapshot(),
    running: false, deviceName: 'Test', fetchImage: async () => '' });
  const view = await Mounted.create(render());
  try {
    const ref = '00112233-4455-4677-8899-001122334455:e:41:0';
    builder.apply({ type: 'event', event: { ...tool, type: 'tool_use_result', is_error: false,
      result_json: JSON.stringify([{ type: 'image', source: { type: 'remote', media_type: 'image/png', ref } }]),
      display: { body_lines: 0 } } });
    await view.update(render());
    assert.match(view.markup, /Viewed an image/);
    assert.match(view.markup, /rc-image-ref/);
    await view.click(view.texts('.rc-tool-head')[0]!);
    assert.doesNotMatch(view.markup, /rc-image-ref/);
  } finally { await view.unmount(); }
});

test('streaming updates only the mounted answer and retains history, including a later agent anchor', async () => {
  const builder = new TranscriptBuilder(Array.from({ length: 1000 }, (_, index) => ({
    role: 'assistant', transcript_uuid: 'uuid-' + index, blocks: [{ type: 'text', text: 'line ' + index }],
  })));
  const send = (text: string) => builder.apply({ type: 'event', event: { type: 'text_delta', text } });
  send('answer');
  builder.apply({ type: 'event', event: { type: 'session_agent_list', session_id: 's', agents: [...messageUIData().agents!] } });
  send(' starts');
  const first = builder.snapshot();
  const historical = first.conversation.items.at(-2)!;
  assert.ok(historical.type === 'narration');
  let reads = 0;
  const text = historical.text;
  Object.defineProperty(historical, 'text', { get() { reads++; return text; } });
  const viewport = { current: null }, following = { current: true };
  const fetchImage = async () => '';
  const render = () => createElement(TranscriptView, { locale: 'en', viewport, following, transcript: builder.snapshot(),
    deviceName: 'Test', running: true, fetchImage });
  const view = await Mounted.create(render());
  try {
    const before = view.texts('.rc-assistant');
    assert.ok(before.length < 100 && before.includes('line 999') && !before.includes('line 1'));
    assert.ok(reads > 0);
    const mountedReads = reads;
    send(' here');
    const second = builder.snapshot();
    assert.equal(second.stream, first.stream);
    assert.equal(second.agentAnchors, first.agentAnchors);
    await view.update(render());
    assert.equal(reads, mountedReads, 'historical narration should not execute on another token');
    assert.equal(view.texts('.rc-assistant').at(-1), 'answer starts here');
    assert.equal(view.texts('.rc-agent-group').length, 1);
    builder.prepend([{ role: 'user', blocks: [{ type: 'text', text: 'older' }] }], 1);
    send(' now');
    const third = builder.snapshot();
    assert.notEqual(third.stream, second.stream);
    assert.equal(third.conversation.items.at(-2), historical);
    await view.update(render());
    assert.equal(view.texts('.rc-assistant').at(-1), 'answer starts here now');
  } finally { await view.unmount(); }
});
