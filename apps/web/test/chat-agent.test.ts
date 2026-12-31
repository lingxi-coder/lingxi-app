import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import type { ChatEvent, ChatTurn, VaultProvider, VaultUpsert } from '../../../packages/llm-vault/contracts';
import { protocolOfDesktopType, desktopTypeOfProtocol, isProviderId, isVaultBaseUrl } from '../../../packages/llm-vault/contracts';
import baseUrls from '../../../packages/llm-vault/fixtures/base-urls.json' with { type: 'json' };
import { AgentHost } from '../src/chat/agent/AgentPane';
import { useModelServices } from '../src/chat/agent/modelServices';
import { createLlmClient, LlmError, type DatasetTurnRequest, type LlmClient } from '../src/chat/agent/client';
import { contextOf, memoryHistory, titleOf, type AgentMessage } from '../src/chat/agent/history';
import { PRESETS } from '../src/chat/agent/ProviderSettings';
import { createSseParser } from '../src/chat/agent/sse';
import type { ChatTarget } from '../src/app/router';

const { create, act } = createRequire(import.meta.url)('react-test-renderer');
const textOf = (node: any): string => typeof node === 'string' ? node : (node?.children ?? []).map(textOf).join('');
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); });

test('agent sse: events come out whole however the text is split', () => {
  const text = 'event: start\ndata: {"provider":"deepseek","model":"m"}\n\n: ping\n\nevent: delta\r\ndata: {"text":"你好"}\r\n\r\nevent: done\ndata: {"reason":"stop"}\n\n';
  for (const size of [1, 3, 8, 1000]) {
    const parser = createSseParser(), out: ChatEvent[] = [];
    for (let i = 0; i < text.length; i += size) out.push(...parser.push(text.slice(i, i + size)));
    out.push(...parser.end());
    assert.deepEqual(out, [{ type: 'start', provider: 'deepseek', model: 'm' }, { type: 'delta', text: '你好' }, { type: 'done', reason: 'stop' }], `size ${size}`);
  }
});

test('agent sse: a frame that never ends stops the stream with one error instead of growing', () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push('event: delta\ndata: {"text":"a"}\n\n'), [{ type: 'delta', text: 'a' }]);
  const chunk = 'x'.repeat(1024 * 1024);
  const out: ChatEvent[] = [];
  out.push(...parser.push('event: delta\ndata: '));
  for (let i = 0; i < 5; i++) out.push(...parser.push(chunk));
  assert.deepEqual(out, [{ type: 'error', code: 'UNAVAILABLE' }]);
  assert.deepEqual(parser.push('\n\nevent: done\ndata: {}\n\n'), [], 'nothing after the break');
  assert.deepEqual(parser.end(), []);
});

const streamOf = (...parts: string[]) => new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(new TextEncoder().encode(part)); controller.close(); } });
test('agent client: requests carry the token and no cookies, and a stream ends with its last event', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    if (url.endsWith('/providers') && init.method !== 'POST') return new Response(JSON.stringify({ providers: [{ id: 'deepseek' }] }));
    if (url.endsWith('/chat')) return new Response(streamOf('event: delta\ndata: {"text":"a"}\n\nevent: de', 'lta\ndata: {"text":"b"}\n\nevent: done\ndata: {"reason":"stop"}\n\n'));
    return new Response(JSON.stringify({ error: { code: 'UPSTREAM_AUTH' } }), { status: 502 });
  }) as unknown as typeof fetch;
  const client = createLlmClient(async () => 'id-token', 'https://llm.example/llmApi', fetcher);
  assert.deepEqual(await client.listProviders(), [{ id: 'deepseek' }]);
  const events: ChatEvent[] = [];
  const last = await client.streamChat({ providerId: 'deepseek', model: 'm', messages: [{ role: 'user', content: 'hi' }] }, event => events.push(event));
  assert.deepEqual(events.map(event => event.type), ['delta', 'delta', 'done']);
  assert.deepEqual(last, { type: 'done', reason: 'stop' });
  assert.equal(seen[0]!.url, 'https://llm.example/llmApi/providers');
  assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'Bearer id-token');
  assert.equal(seen[0]!.init.credentials, 'omit');
  await assert.rejects(client.testProvider('deepseek'), (error: unknown) => error instanceof LlmError && error.code === 'UPSTREAM_AUTH');
});

test('agent client: a stream that stops without done or error is INTERRUPTED, and a lost connection is NETWORK', async () => {
  const cut = createLlmClient(async () => 't', 'https://x', (async () => new Response(streamOf('event: delta\ndata: {"text":"a"}\n\n'))) as unknown as typeof fetch);
  assert.deepEqual(await cut.streamChat({ providerId: 'p', model: 'm', messages: [] }, () => undefined), { type: 'error', code: 'INTERRUPTED' });
  const offline = createLlmClient(async () => 't', 'https://x', (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch);
  await assert.rejects(offline.listProviders(), { code: 'NETWORK' });
});

test('agent history: titles, the context window and the per-user limit', async () => {
  assert.equal(titleOf('  How do I\n  write a haiku?  '), 'How do I write a haiku?');
  assert.equal(titleOf('x'.repeat(60)).length, 40);
  const m = (role: 'user' | 'assistant', content: string, more: Partial<AgentMessage> = {}): AgentMessage => ({ id: content, role, content, at: 0, ...more });
  assert.deepEqual(contextOf([m('user', 'a'), m('assistant', 'b'), m('user', 'c')]), [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]);
  assert.deepEqual(contextOf([m('user', 'a'), m('assistant', '', { error: 'TIMEOUT' }), m('user', 'c')]), [{ role: 'user', content: 'a\n\nc' }], 'an empty failed answer is dropped and the two prompts join');
  assert.deepEqual(contextOf([m('user', 'a'), m('assistant', '\n\n', { stopped: true }), m('user', 'c')]), [{ role: 'user', content: 'a\n\nc' }], 'so is one that is only whitespace');
  assert.deepEqual(contextOf([m('user', 'x'.repeat(50)), m('assistant', 'y'.repeat(50)), m('user', 'z'.repeat(30))], 100), [{ role: 'user', content: 'z'.repeat(30) }], 'older turns beyond the budget drop, never leaving an answer first');
  assert.deepEqual(contextOf([m('user', 'q'.repeat(500))], 100), [{ role: 'user', content: 'q'.repeat(100) }]);

  const history = memoryHistory(2);
  for (const [id, updatedAt] of [['a', 1], ['b', 3], ['c', 2]] as const) await history.put({ uid: 'u', id, title: id, createdAt: 0, updatedAt, messages: [] });
  await history.put({ uid: 'other', id: 'z', title: 'z', createdAt: 0, updatedAt: 0, messages: [] });
  assert.deepEqual((await history.list('u')).map(chat => chat.id), ['b', 'c'], 'the oldest goes beyond the limit');
  assert.equal(await history.get('u', 'z'), undefined, 'chats are per user');
});

test('llm-vault contracts: ids and Desktop provider types map both ways', () => {
  assert.ok(isProviderId('deepseek') && !isProviderId('builtin') && !isProviderId('Deep'));
  assert.equal(protocolOfDesktopType('anthropic'), 'anthropic_messages');
  assert.equal(protocolOfDesktopType('azure-openai'), 'other');
  assert.equal(desktopTypeOfProtocol('gemini_generate_content'), 'gemini');
  assert.ok(PRESETS.some(preset => preset.id === 'deepseek' && preset.protocol === 'open_ai_chat'));
});

test('agent history: a long chat sends at most the proxy\'s 200 messages, still starting with a user message', () => {
  const messages = Array.from({ length: 301 }, (_, i): AgentMessage => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, at: 0 }));
  const context = contextOf(messages);
  assert.ok(context.length <= 200, `${context.length} messages`);
  assert.equal(context[0]!.role, 'user');
  assert.equal(context.at(-1)!.content, 'm300');
});

const deepseek: VaultProvider = { id: 'deepseek', presetId: 'deepseek', label: 'DeepSeek', protocol: 'open_ai_chat', desktopType: null, baseUrl: 'https://api.deepseek.com',
  models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }], defaultModel: 'deepseek-flash', apiVersion: null, region: null, keyHint: 'sk-…0001', source: 'desktop',
  revision: 1, webUsable: true, createdAt: 0, updatedAt: 0 };

function fakeClient(providers: VaultProvider[], stream: LlmClient['streamChat'] = async (_turn, onEvent) => { onEvent({ type: 'delta', text: 'Hel' }); onEvent({ type: 'delta', text: 'lo **there**' }); const done: ChatEvent = { type: 'done', reason: 'stop' }; onEvent(done); return done; }) {
  const calls: { upserts: VaultUpsert[]; turns: ChatTurn[]; tests: string[] } = { upserts: [], turns: [], tests: [] };
  const client: LlmClient = {
    listProviders: async () => providers,
    upsertProvider: async input => { calls.upserts.push(input); return { ...deepseek, id: input.id, source: 'web' }; },
    deleteProvider: async () => undefined,
    testProvider: async id => { calls.tests.push(id); return { ok: true }; },
    streamChat: async (turn, onEvent, signal) => { calls.turns.push(turn); return stream(turn, onEvent, signal); },
  };
  return { client, calls };
}

function mount(client: LlmClient, target: ChatTarget = { kind: 'home' }, history = memoryHistory(), frame = (callback: () => void) => callback()) {
  const opened: [ChatTarget, boolean | undefined][] = [], lists: unknown[] = [];
  const props = { uid: 'alice', name: 'Alice', locale: 'en', client, history, frame,
    onAgentChats: (chats: unknown) => lists.push(chats), open: (next: ChatTarget, replace?: boolean) => opened.push([next, replace]) };
  // The workspace owns the model services; the test hosts them the same way.
  const Host = ({ target }: { target: ChatTarget }) => createElement(AgentHost, { ...props, target, models: useModelServices(client) });
  let root: any;
  act(() => { root = create(createElement(Host, { target })); });
  return { root, opened, lists, history, rerender: (next: ChatTarget) => act(() => root.update(createElement(Host, { target: next }))) };
}
const type = (root: any, text: string) => act(() => root.root.findByType('textarea').props.onChange({ target: { value: text } }));
const button = (root: any, label: string) => root.root.find((node: any) => node.type === 'button' && (node.props['aria-label'] === label || textOf(node) === label));

test('agent pane: without a model service it says so, and sending opens the setup with the draft kept', async () => {
  const { client } = fakeClient([]);
  const { root } = mount(client);
  await flush();
  assert.match(textOf(root.toJSON()), /Connect a model service to start chatting/u);
  type(root, 'Draft question');
  act(() => button(root, 'Send').props.onClick());
  const dialog = root.root.findByType('dialog');
  assert.match(textOf(dialog), /DeepSeek/u);
  assert.equal(root.root.findByType('textarea').props.value, 'Draft question');
});

test('agent pane: a sent prompt becomes a chat, streams its answer and is kept in this browser', async () => {
  const { client, calls } = fakeClient([deepseek]);
  const { root, opened, lists, history, rerender } = mount(client);
  await flush();
  type(root, 'Say hello');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  assert.equal(opened[0]![0].kind, 'agent');
  assert.equal(opened[0]![1], true, 'the new chat takes over the URL without a history entry');
  const id = (opened[0]![0] as { id: string }).id;
  rerender({ kind: 'agent', id });
  await flush();
  assert.deepEqual(calls.turns[0], { providerId: 'deepseek', model: 'deepseek-flash', messages: [{ role: 'user', content: 'Say hello' }] });
  const text = textOf(root.toJSON());
  assert.match(text, /Say hello/u);
  assert.match(text, /Hello there/u);
  const saved = await history.get('alice', id);
  assert.equal(saved?.title, 'Say hello');
  assert.deepEqual(saved?.messages.map(message => [message.role, message.content]), [['user', 'Say hello'], ['assistant', 'Hello **there**']]);
  assert.ok(lists.some(list => Array.isArray(list) && list.some((chat: any) => chat.id === id)), 'the sidebar learns of the chat');
});

test('branching at a final answer keeps the prefix, leaves the original intact and sends nothing', async () => {
  const { client, calls } = fakeClient([deepseek]);
  const history = memoryHistory();
  const messages: AgentMessage[] = [
    { id: 'q1', at: 1, role: 'user', content: 'First question' },
    { id: 'progress', at: 2, role: 'assistant', content: 'Checking…' },
    { id: 'a1', at: 3, role: 'assistant', content: 'First answer' },
    { id: 'q2', at: 4, role: 'user', content: 'Later question' },
    { id: 'a2', at: 5, role: 'assistant', content: 'Later answer' },
  ];
  const original = { id: 'source', title: 'First question', uid: 'alice', createdAt: 1, updatedAt: 5,
    providerId: 'deepseek', model: 'deepseek-flash', messages, historyVersion: 'source-version' };
  await history.put(original);
  const { root, opened, rerender } = mount(client, { kind: 'agent', id: original.id }, history);
  await flush();
  const menus = root.root.findAllByProps({ 'aria-label': 'More' });
  assert.equal(menus.length, 2, 'no feedback or more menu on progress updates');
  act(() => menus[0].props.onClick());
  act(() => button(root, 'Branch in new chat').props.onClick());
  const [target, replace] = opened[0]!;
  assert.equal(target.kind, 'agent');
  assert.notEqual(target.id, original.id);
  assert.ok(!replace);
  rerender(target);
  await flush();
  const branch = await history.get('alice', target.id);
  assert.deepEqual(branch?.messages, messages.slice(0, 3));
  assert.equal(branch?.providerId, original.providerId);
  assert.equal(branch?.model, original.model);
  assert.notEqual(branch?.historyVersion, original.historyVersion);
  assert.doesNotMatch(textOf(root.toJSON()), /Later/u);
  assert.equal(calls.turns.length, 0);
  type(root, 'Continue here');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  assert.deepEqual(calls.turns[0]?.messages.map(m => m.content), ['First question', 'Checking…\n\nFirst answer', 'Continue here']);
  assert.deepEqual(await history.get('alice', original.id), original);
  act(() => root.unmount());
});

test('agent pane preserves a Dataset proposal across reload and applies it only after approval', async () => {
  const { client, calls } = fakeClient([deepseek]);
  const history = memoryHistory();
  const requests: DatasetTurnRequest[] = [];
  client.datasetTurn = async request => {
    requests.push(request);
    const { id } = request;
    if (request.action === 'start' || request.action === 'get') {
      return { id, state: 'approval', answer: '', approval: 'synthetic-approval',
        calls: [{ id: 'synthetic-call', name: 'DataWrite', arguments: { action: 'patch', dataset: 'stock', record: 'a', expectedRevision: 1, schemaVersion: 1, partition: 'p', changes: { qty: 9 } } }] };
    }
    if (request.action === 'approve') {
      assert.equal(request.approval, 'synthetic-approval');
      return { id, state: 'ready', answer: '' };
    }
    assert.equal(request.action, 'advance');
    return { id, state: 'done', answer: 'Inventory updated' };
  };
  const initial = mount(client, { kind: 'home' }, history);
  await flush();
  act(() => button(initial.root, 'Dataset').props.onClick());
  type(initial.root, 'Set inventory to 9');
  act(() => button(initial.root, 'Send').props.onClick());
  await flush();
  const target = initial.opened[0]![0];
  assert.equal(target.kind, 'agent');
  assert.deepEqual(requests.map(request => request.action), ['start']);
  assert.equal(calls.turns.length, 0);
  act(() => initial.root.unmount());

  const reloaded = mount(client, target, history);
  await flush();
  act(() => button(reloaded.root, 'Resume').props.onClick());
  await flush();
  assert.match(textOf(reloaded.root.toJSON()), /Change record/u);
  assert.match(textOf(reloaded.root.toJSON()), /"qty": 9/u);
  assert.deepEqual(requests.map(request => request.action), ['start', 'get']);

  act(() => button(reloaded.root, 'Approve').props.onClick());
  await flush();
  assert.deepEqual(requests.map(request => request.action), ['start', 'get', 'approve', 'advance']);
  assert.ok(requests.every(request => request.id === requests[0]!.id));
  assert.match(textOf(reloaded.root.toJSON()), /Inventory updated/u);
  assert.equal((await history.get('alice', target.id))?.messages.at(-1)?.datasetTurn?.pending, false);
});

test('agent pane: Stop ends the answer and keeps what arrived', async () => {
  const { client } = fakeClient([deepseek], (_turn, onEvent, signal) => new Promise((_, reject) => {
    onEvent({ type: 'delta', text: 'Partial' });
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const { root, opened, history, rerender } = mount(client);
  await flush();
  type(root, 'Long question');
  act(() => button(root, 'Send').props.onClick());
  rerender(opened[0]![0]);
  await flush();
  act(() => button(root, 'Stop').props.onClick());
  await flush();
  const text = textOf(root.toJSON());
  assert.match(text, /Partial/u);
  assert.match(text, /Stopped/u);
  assert.equal(root.root.findAllByProps({ className: 'assistant-actions' }).length, 0);
  const saved = await history.get('alice', (opened[0]![0] as { id: string }).id);
  assert.equal(saved?.messages.at(-1)?.stopped, true);
});

const endless: LlmClient['streamChat'] = (_turn, onEvent, signal) => new Promise((_, reject) => {
  onEvent({ type: 'delta', text: 'Partial' });
  signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});

test('agent pane: leaving a chat while it streams keeps the whole answer, marked stopped', async () => {
  const { client } = fakeClient([deepseek], endless);
  // Frames never come, as in a background tab: the answer is only in the run until it ends.
  const { root, opened, history, rerender } = mount(client, { kind: 'home' }, memoryHistory(), () => undefined);
  await flush();
  type(root, 'Long question');
  act(() => button(root, 'Send').props.onClick());
  rerender(opened[0]![0]);
  await flush();
  rerender({ kind: 'home' });
  await flush();
  const saved = await history.get('alice', (opened[0]![0] as { id: string }).id);
  assert.equal(saved?.messages.at(-1)?.content, 'Partial');
  assert.equal(saved?.messages.at(-1)?.stopped, true);
});

test('agent pane: a chat deleted while its answer streams stays deleted', async () => {
  const { client } = fakeClient([deepseek], endless);
  const { root, opened, lists, history, rerender } = mount(client);
  await flush();
  type(root, 'Long question');
  act(() => button(root, 'Send').props.onClick());
  const id = (opened[0]![0] as { id: string }).id;
  rerender(opened[0]![0]);
  await flush();
  await act(async () => { button(root, 'Delete this chat').props.onClick(); });
  await flush();
  assert.equal(await history.get('alice', id), undefined);
  assert.deepEqual(opened.at(-1), [{ kind: 'home' }, true]);
  assert.ok(!(lists.at(-1) as { id: string }[]).some(chat => chat.id === id), 'the sidebar does not list it again');
});

test('agent pane: a model picked while the answer streams stays picked', async () => {
  const twoModels = { ...deepseek, models: [{ id: 'deepseek-flash' }, { id: 'deepseek-pro' }] };
  let emit!: (event: ChatEvent) => void, finish!: () => void;
  const { client } = fakeClient([twoModels], (_turn, onEvent) => new Promise(resolve => {
    emit = onEvent; finish = () => { const done: ChatEvent = { type: 'done', reason: 'stop' }; onEvent(done); resolve(done); };
  }));
  const { root, opened, history, rerender } = mount(client);
  await flush();
  type(root, 'Question');
  act(() => button(root, 'Send').props.onClick());
  rerender(opened[0]![0]);
  await flush();
  act(() => root.root.findByType('select').props.onChange({ target: { value: 'deepseek\ndeepseek-pro' } }));
  act(() => emit({ type: 'delta', text: 'more' }));
  await act(async () => { finish(); });
  await flush();
  assert.equal(root.root.findByType('select').props.value, 'deepseek\ndeepseek-pro');
  assert.equal((await history.get('alice', (opened[0]![0] as { id: string }).id))?.model, 'deepseek-pro');
});

test('agent pane: Enter that confirms an input-method candidate does not send', async () => {
  const { client, calls } = fakeClient([deepseek]);
  const { root } = mount(client);
  await flush();
  type(root, 'ni hao');
  let prevented = false;
  act(() => root.root.findByType('textarea').props.onKeyDown({ key: 'Enter', shiftKey: false, keyCode: 229, nativeEvent: { isComposing: false }, preventDefault() { prevented = true; } }));
  await flush();
  assert.equal(calls.turns.length, 0);
  assert.equal(prevented, false);
  assert.equal(root.root.findByType('textarea').props.value, 'ni hao');
});

test('agent pane: a chat whose model the service no longer offers uses the service default', async () => {
  const history = memoryHistory();
  await history.put({ uid: 'alice', id: 'old', title: 'Old', createdAt: 0, updatedAt: 0, providerId: 'deepseek', model: 'deepseek-retired',
    messages: [{ id: 'q', role: 'user', content: 'Before', at: 0 }, { id: 'a', role: 'assistant', content: 'Answer', at: 0 }] });
  const { client, calls } = fakeClient([deepseek]);
  const { root } = mount(client, { kind: 'agent', id: 'old' }, history);
  await flush();
  assert.equal(root.root.findByType('select').props.value, 'deepseek\ndeepseek-flash');
  type(root, 'Again');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  assert.equal(calls.turns[0]?.model, 'deepseek-flash');
});

test('agent pane: an upstream error shows its meaning, and Retry asks again', async () => {
  let attempt = 0;
  const { client, calls } = fakeClient([deepseek], async (_turn, onEvent) => {
    attempt++;
    const last: ChatEvent = attempt === 1 ? { type: 'error', code: 'UPSTREAM_AUTH' } : { type: 'done', reason: 'stop' };
    if (attempt > 1) onEvent({ type: 'delta', text: 'Second try' });
    onEvent(last); return last;
  });
  const { root, opened, rerender } = mount(client);
  await flush();
  type(root, 'Hi');
  act(() => button(root, 'Send').props.onClick());
  rerender(opened[0]![0]);
  await flush();
  assert.match(textOf(root.toJSON()), /rejected this key/u);
  act(() => button(root, 'Retry').props.onClick());
  await flush();
  assert.equal(calls.turns.length, 2);
  assert.deepEqual(calls.turns[1]!.messages, [{ role: 'user', content: 'Hi' }]);
  assert.match(textOf(root.toJSON()), /Second try/u);
  assert.doesNotMatch(textOf(root.toJSON()), /rejected this key/u);
});

test('agent pane: a link to a chat this browser does not have says so', async () => {
  const { client } = fakeClient([deepseek]);
  const { root } = mount(client, { kind: 'agent', id: 'not-here' });
  await flush();
  assert.match(textOf(root.toJSON()), /not in this browser/u);
});

test('model settings: a preset key is sent once, cleared from the form and checked', async () => {
  const { client, calls } = fakeClient([]);
  const { root } = mount(client, { kind: 'providers' });
  await flush();
  act(() => root.root.find((node: any) => node.type === 'button' && /^DeepSeek/u.test(node.props['aria-label'] ?? '')).props.onClick());
  const key = root.root.find((node: any) => node.type === 'input' && node.props.type === 'password');
  act(() => key.props.onChange({ target: { value: '  sk-test-0001  ' } }));
  await act(async () => { root.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
  await flush();
  assert.deepEqual(calls.upserts, [{ action: 'upsert', id: 'deepseek', presetId: 'deepseek', apiKey: 'sk-test-0001' }]);
  assert.deepEqual(calls.tests, ['deepseek']);
  assert.match(textOf(root.root.findByType('dialog')), /DeepSeek is connected/u);
  assert.equal(root.root.findAll((node: any) => node.type === 'input' && node.props.type === 'password').length, 0, 'the form closed with the key gone');
});

test('model settings: after a failed check, saving again changes the record just saved', async () => {
  const upserts: VaultUpsert[] = [];
  let revision = 1;
  const { client } = fakeClient([deepseek]);
  client.upsertProvider = async input => { upserts.push(input); return { ...deepseek, id: input.id, presetId: input.presetId ?? null, source: 'web', revision: ++revision }; };
  client.testProvider = async () => ({ ok: false, code: 'UPSTREAM_AUTH' });
  const { root } = mount(client, { kind: 'providers' });
  await flush();
  const field = (placeholder: string) => root.root.find((node: any) => node.type === 'input' && node.props.placeholder === placeholder);
  const key = () => root.root.find((node: any) => node.type === 'input' && node.props.type === 'password');
  const closeFeedback = () => act(() => root.root.findByType('dialog').props.onClose());
  const submit = async (value: string) => {
    act(() => key().props.onChange({ target: { value } }));
    await act(async () => { root.root.findByProps({ className: 'agent-form' }).props.onSubmit({ preventDefault() {} }); });
    await flush();
  };
  act(() => button(root, 'Replace key').props.onClick());
  await submit('sk-wrong-0001');
  assert.match(textOf(root.root.findByType('dialog')), /Saved, but the check failed/u);
  closeFeedback();
  await submit('sk-right-0002');
  closeFeedback();
  assert.deepEqual(upserts.map(input => input.expectedRevision), [1, 2], 'the second save is at the revision the first one wrote');

  act(() => button(root, 'Cancel').props.onClick());
  act(() => root.root.find((node: any) => node.type === 'button' && /^Custom/u.test(textOf(node))).props.onClick());
  act(() => field('my-gateway').props.onChange({ target: { value: 'deepseek' } }));
  act(() => field('https://api.example.com/v1').props.onChange({ target: { value: 'https://gw.example.com/v1' } }));
  act(() => field('model-a, model-b').props.onChange({ target: { value: 'm1' } }));
  await submit('sk-gw-0001');
  assert.match(textOf(root.root.findByType('dialog')), /belongs to a listed service/u, 'a custom service cannot take a listed service\'s id');
  closeFeedback();
  act(() => field('my-gateway').props.onChange({ target: { value: 'gw' } }));
  await submit('sk-gw-0001');
  closeFeedback();
  await submit('sk-gw-0002');
  assert.deepEqual(upserts.slice(2).map(input => [input.id, input.apiKey, input.expectedRevision]), [['gw', 'sk-gw-0001', undefined], ['gw', 'sk-gw-0002', 4]]);
  assert.doesNotMatch(textOf(root.toJSON()), /already exists/u);
});

test('model settings: saved services show where their key came from and never the key', async () => {
  const { client } = fakeClient([deepseek, { ...deepseek, id: 'azure', label: 'Azure', presetId: null, protocol: 'other', webUsable: false, source: 'desktop' }]);
  const { root } = mount(client, { kind: 'providers' });
  await flush();
  const text = textOf(root.toJSON());
  assert.match(text, /sk-…0001 · From the desktop app/u);
  assert.match(text, /Desktop only/u);
});

test('contracts: clients refuse the base URLs the vault refuses, by the same table', () => {
  for (const ok of baseUrls.accept) assert.equal(isVaultBaseUrl(ok), true, ok);
  for (const bad of baseUrls.reject) assert.equal(isVaultBaseUrl(bad), false, bad);
});

test('provider requests bound token, transport, and JSON. A late token cannot start a write', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['token', 'transport', 'body']) {
    let release!: (token: string) => void, calls = 0;
    const client = createLlmClient(async () => phase === 'token' ? new Promise<string>(resolve => { release = resolve; }) : 'token',
      'https://unused.test', async () => {
        calls++;
        if (phase === 'transport') return new Promise<Response>(() => {});
        return { ok: true, json: () => new Promise(() => {}) } as Response;
      });
    const pending = assert.rejects(client.deleteProvider('test', 1), { name: 'TimeoutError' });
    await new Promise(resolve => setImmediate(resolve));
    context.mock.timers.tick(20_001);
    await pending;
    if (phase === 'token') release('late');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, phase === 'token' ? 0 : 1);
  }
});

test('provider reload ignores a previous generation and aborts on unmount', async () => {
  const { client } = fakeClient([]);
  const requests: { signal: AbortSignal; done(list: VaultProvider[]): void }[] = [];
  client.listProviders = signal => new Promise(resolve => requests.push({ signal: signal!, done: resolve }));
  let model!: ReturnType<typeof useModelServices>, root: any;
  const Host = () => { model = useModelServices(client); return null; };
  act(() => { root = create(createElement(Host)); });
  act(() => model.load());
  assert.equal(requests[0].signal.aborted, true);
  requests[1].done([deepseek]); await flush();
  requests[0].done([]); await flush();
  assert.deepEqual(model.providers, { state: 'ready', list: [deepseek] });
  act(() => root.unmount());
  assert.equal(requests[1].signal.aborted, true);
});

test('provider write timeout refreshes the list once without resubmitting the key', async () => {
  const { client } = fakeClient([]);
  let writes = 0, reads = 0;
  client.listProviders = async () => ++reads === 1 ? [] : [deepseek];
  client.upsertProvider = async () => { writes++; throw new DOMException('Timed out', 'TimeoutError'); };
  const { root } = mount(client, { kind: 'providers' });
  await flush();
  act(() => root.root.find((n: any) => n.type === 'button' && /^DeepSeek/u.test(n.props['aria-label'] ?? '')).props.onClick());
  act(() => root.root.findByProps({ type: 'password' }).props.onChange({ target: { value: 'fixture-value' } }));
  act(() => root.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  await flush();
  assert.equal(writes, 1);
  assert.equal(reads, 2);
  assert.match(textOf(root.toJSON()), /timed out/u);
  assert.equal(button(root, 'Check').props.disabled, false);
  act(() => root.unmount());
});

test('a long agent thread pages older rows and only the live answer updates between frames', async () => {
  let chunk!: (event: ChatEvent) => void;
  const { client } = fakeClient([deepseek], (_turn, onEvent, signal) => new Promise((_, reject) => {
    chunk = onEvent;
    signal?.addEventListener('abort', () => reject(signal.reason));
  }));
  const history = memoryHistory();
  await history.put({ id: 'long', uid: 'alice', title: 'Chat', createdAt: 1, updatedAt: 1,
    messages: Array.from({ length: 1000 }, (_, i) => ({ id: String(i), at: i, role: i % 2 ? 'assistant' : 'user', content: 'text-' + i })) });
  const { root } = mount(client, { kind: 'agent', id: 'long' }, history);
  await flush();
  const rows = () => root.root.findByProps({ className: 'agent-transcript' }).findAllByType('li');
  assert.equal(rows().length, 60);
  act(() => button(root, 'Show earlier messages').props.onClick());
  assert.equal(rows().length, 120);
  type(root, 'next');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  const prior = rows()[0].props;
  for (const text of ['hello', ' again']) act(() => chunk({ type: 'delta', text }));
  assert.equal(rows()[0].props, prior, 'unchanged historical elements were not recreated');
  assert.match(textOf(root.toJSON()), /hello again/u);
  act(() => button(root, 'Stop').props.onClick()); await flush();
  const saved = await history.get('alice', 'long');
  assert.equal(saved?.messages.length, 1002);
  assert.equal(saved?.messages.at(-1)?.content, 'hello again');
  assert.equal(saved?.messages.at(-1)?.stopped, true);
  act(() => root.unmount());
});

test('model services wait for first Agent use, survive pane switches and cancel on account change', async () => {
  const { client } = fakeClient([]);
  const signals: AbortSignal[] = [];
  client.listProviders = async signal => { signals.push(signal!); return [deepseek]; };
  let model!: ReturnType<typeof useModelServices>, root: any;
  const Host = ({ enabled }: { enabled: boolean }) => { model = useModelServices(client, enabled); return null; };
  const render = (enabled: boolean, key = 'alice') => createElement(Host, { enabled, key });
  act(() => { root = create(render(false)); });
  assert.equal(signals.length, 0);
  act(() => root.update(render(true)));
  await flush();
  act(() => root.update(render(false)));
  act(() => root.update(render(true)));
  assert.equal(signals.length, 1);
  assert.deepEqual(model.providers, { state: 'ready', list: [deepseek] });
  act(() => root.update(render(false, 'bob')));
  assert.equal(signals[0].aborted, true);
  assert.equal(signals.length, 1);
  act(() => root.update(render(true, 'bob')));
  await flush();
  assert.equal(signals.length, 2);
  act(() => root.unmount());
});


test('failed final writes keep the latest answer under the right account and retry after switching chats', async () => {
  const store = memoryHistory(), { client } = fakeClient([deepseek]);
  let full = true;
  const history = { ...store, persistent: true, async put(chat: Parameters<typeof store.put>[0]) {
    if (full && chat.messages.at(-1)?.content) throw new DOMException('full', 'QuotaExceededError');
    return store.put(chat);
  } };
  const { root, opened, rerender } = mount(client, { kind: 'home' }, history);
  await flush();
  type(root, 'Question');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  const target = opened[0]![0] as { kind: 'agent'; id: string };
  assert.equal((await store.get('alice', target.id))?.messages.at(-1)?.content, '');
  assert.match(textOf(root.toJSON()), /Retry save/);
  rerender({ kind: 'home' });
  await flush();
  rerender(target);
  await flush();
  assert.match(textOf(root.toJSON()), /Hello/);
  assert.equal(await store.get('bob', target.id), undefined);
  full = false;
  act(() => button(root, 'Retry save').props.onClick());
  await flush();
  assert.doesNotMatch(textOf(root.toJSON()), /Retry save/);
  assert.equal((await store.get('alice', target.id))?.messages.at(-1)?.content, 'Hello **there**');
  act(() => root.unmount());
});

test('a failed deletion stays on the chat and permits more writes before a successful retry', async () => {
  const store = memoryHistory(), { client } = fakeClient([deepseek]);
  let abort = true;
  const history = { ...store, async remove(uid: string, id: string) {
    if (abort) throw new DOMException('abort', 'AbortError');
    await store.remove(uid, id);
  } };
  const { root, opened, rerender } = mount(client, { kind: 'home' }, history);
  await flush();
  type(root, 'First');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  const target = opened[0]![0] as { kind: 'agent'; id: string };
  rerender(target);
  await flush();
  act(() => button(root, 'Delete this chat').props.onClick());
  await flush();
  assert.equal(opened.length, 1);
  assert.match(textOf(root.toJSON()), /Retry delete/);
  type(root, 'Second');
  act(() => button(root, 'Send').props.onClick());
  await flush();
  assert.equal((await store.get('alice', target.id))?.messages.length, 4);
  abort = false;
  act(() => button(root, 'Retry delete').props.onClick());
  await flush();
  assert.deepEqual(opened.at(-1), [{ kind: 'home' }, true]);
  assert.equal(await store.get('alice', target.id), undefined);
  act(() => root.unmount());
});
