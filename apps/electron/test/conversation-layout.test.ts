import test from 'node:test';
import assert from 'node:assert/strict';

import { appendUserPrompt, emptyConversation, reduceEvent, conversationFromMessages } from '../src/renderer/bridge/conversation';

test('conversation items keep user and assistant roles for split message layout', () => {
  const user = appendUserPrompt(emptyConversation(), 'hello').items[0];
  assert.equal(user.type, 'narration');
  assert.equal(user.role, 'user');

  const assistant = reduceEvent(emptyConversation(), { type: 'text_delta', text: 'hi' }).items[0];
  assert.equal(assistant.type, 'narration');
  assert.equal(assistant.role, 'assistant');
});

test('the reply clock comes from the first text delta or the saved timestamp', () => {
  const start = reduceEvent(emptyConversation(), { type: 'text_delta', text: 'Hi' }, 1234);
  const streamed = reduceEvent(start, { type: 'text_delta', text: '!' }, 5678).items[0];
  const saved = conversationFromMessages([
    { role: 'assistant', sent_at_ms: 1234, blocks: [{ type: 'text', text: 'Hi!' }] },
  ]).items[0];
  for (const row of [streamed, saved]) {
    assert.equal(row.type, 'narration');
    assert.equal(row.sentAt, 1234);
  }
});

test('an echoed prompt records the send instant, and resumed history does not invent one', () => {
  const sentAt = Date.parse('2026-08-26T23:35:00.000Z');
  const item = appendUserPrompt(emptyConversation(), 'hello', [], sentAt).items[0];
  assert.equal(item.type === 'narration' ? item.sentAt : undefined, sentAt);
  // A row without a recorded timestamp must not invent one.
  const restored = conversationFromMessages([
    { role: 'user', blocks: [{ type: 'text', text: 'question' }] },
  ]).items[0];
  assert.equal(restored.type === 'narration' ? restored.sentAt : undefined, undefined);
});

test('resumed transcripts assign the correct side to each message', () => {
  const state = conversationFromMessages([
    { role: 'user', blocks: [{ type: 'text', text: 'question' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: 'answer' }] },
  ]);
  const narrations = state.items.filter((item) => item.type === 'narration');
  assert.deepEqual(narrations.map((item) => item.role), ['user', 'assistant']);
  assert.deepEqual(narrations.map((item) => item.streamed), [undefined, undefined]);
});

test('optimistic user prompts retain inline image attachments for the messages view', () => {
  const image = { media_type: 'image/png', base64: 'iVBORw0KGgo=' };
  const item = appendUserPrompt(emptyConversation(), 'describe this', [image]).items[0];
  assert.deepEqual(item.type === 'narration' ? item.images : undefined, [{
    media_type: image.media_type,
    url: `data:${image.media_type};base64,${image.base64}`,
  }]);
});

test('resumed user prompts recover durable inline image projections', () => {
  const image = { media_type: 'image/jpeg', url: 'data:image/jpeg;base64,/9j/4AAQ' };
  const state = conversationFromMessages([{ role: 'user', blocks: [{ type: 'text', text: 'describe this' }], images: [image] }]);
  const item = state.items[0];
  assert.deepEqual(item.type === 'narration' ? item.images : undefined, [image]);
});

test('resumed user rows made only of invisible format characters are omitted', () => {
  const state = conversationFromMessages([
    { role: 'user', blocks: [{ type: 'text', text: '\u200B\u200C\uFEFF' }] },
    { role: 'user', blocks: [{ type: 'text', text: 'visible prompt' }] },
  ]);
  const narrations = state.items.filter((item) => item.type === 'narration');
  assert.deepEqual(narrations.map((item) => item.type === 'narration' ? item.text : ''), ['visible prompt']);
  assert.equal(appendUserPrompt(emptyConversation(), '\u200B\u200C\uFEFF').items.length, 0);
});

test('resumed text preserves zero-width joiners inside visible content', () => {
  const text = '👩‍💻';
  const state = conversationFromMessages([{ role: 'user', blocks: [{ type: 'text', text }] }]);
  const item = state.items[0];
  assert.equal(item.type === 'narration' ? item.text : undefined, text);

  const optimistic = appendUserPrompt(emptyConversation(), text).items[0];
  assert.equal(optimistic.type === 'narration' ? optimistic.text : undefined, text);
});

test('cold resume restores persisted clocks for repeated prompts and image-only messages', () => {
  const first = Date.parse('2026-08-26T23:35:00Z');
  const second = first + 60_000;
  const state = reduceEvent(emptyConversation(), {
    type: 'session_resumed', session_id: 'resumed', mode: 'code',
    messages: [
      { role: 'user', sent_at_ms: first, blocks: [{ type: 'text', text: 'same prompt' }] },
      { role: 'user', sent_at_ms: second, blocks: [{ type: 'text', text: 'same prompt' }] },
      { role: 'user', sent_at_ms: second + 60_000, blocks: [], images: [{ media_type: 'image/png', url: 'data:image/png;base64,YQ==' }] },
    ],
  });
  assert.deepEqual(state.items.map(item => item.type === 'narration' ? item.sentAt : undefined),
    [first, second, second + 60_000]);
});

test('restored messages omit unavailable or invalid clocks without inventing a current time', () => {
  for (const sent_at_ms of [undefined, null, NaN, Infinity, 9e15]) {
    const item = conversationFromMessages([
      { role: 'user', sent_at_ms, blocks: [{ type: 'text', text: 'hello' }] },
    ]).items[0];
    assert.equal(item.type === 'narration' ? item.sentAt : undefined, undefined);
  }
});
