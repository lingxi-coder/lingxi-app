import { test } from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import type { BaseEvent, RunAgentInput } from '@lingxi/local-app-agui';
import { LOCAL_APP_SDK } from '../src/preload/localAppSdk.ts';
import { chatCreationIndexedDb } from './support/chat-creation-indexeddb.ts';

function createPage(options: { db?: ReturnType<typeof chatCreationIndexedDb>; host?: string; revision?: number; create?: (input: any) => Promise<any>; status?: (input: any) => Promise<any> } = {}) {
  const calls: Array<{ method: string; args?: unknown }> = [];
  const dispatched: Array<{ type: string; detail?: unknown }> = [];
  let activeInput: RunAgentInput | undefined;
  let history: unknown[] = [];
  const historyCursors = new Map<string, number>();
  const sandbox: Record<string, any> = {
    URL,
    Request,
    Headers,
    File,
    ArrayBuffer,
    TextEncoder,
    AbortController,
    crypto: webcrypto,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    setTimeout,
    clearTimeout,
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, options: { detail?: unknown } = {}) { this.type = type; this.detail = options.detail; }
    },
    location: { protocol: 'lingxi-app:', host: options.host ?? 'test-app', href: `lingxi-app://${options.host ?? 'test-app'}/` },
    indexedDB: options.db ?? chatCreationIndexedDb(),
    fetch: globalThis.fetch.bind(globalThis),
    dispatchEvent: (event: { type: string; detail?: unknown }) => { dispatched.push(event); return true; },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  const fromJson = runInNewContext('(json) => JSON.parse(json)', sandbox) as (json: string) => any;
  sandbox.structuredClone = runInNewContext('(value) => JSON.parse(JSON.stringify(value))', sandbox);
  const inPage = (value: unknown) => fromJson(JSON.stringify(value));

  const runEvents = (input: RunAgentInput): BaseEvent[] => inPage([
    { type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId, protocolVersion: '1.0' },
    { type: 'TEXT_MESSAGE_START', messageId: 'assistant-1', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'assistant-1', delta: 'answer' },
    { type: 'TEXT_MESSAGE_END', messageId: 'assistant-1' },
    { type: 'RUN_FINISHED', threadId: input.threadId, runId: input.runId, outcome: { type: 'success' }, result: 'answer' },
  ]);

  const bridge = {
    info: async () => inPage({ id: options.host ?? 'test-app', name: 'Meal', revision: options.revision ?? 1, platform: 'desktop', services: ['api'] }),
    clipboard: { read: async () => '', write: async () => {} },
    notify: async () => {},
    process: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
    serviceSocketUrl: async () => 'ws://localhost/__services/api/',
    files: {
      pick: async () => inPage({ files: [] }),
      pickDirectory: async () => null,
      readChunk: async (root: string, path: string, offset: number) => {
        calls.push({ method: 'files.readChunk', args: { root, path, offset } });
        return { bytes: new ArrayBuffer(1), nextOffset: null, size: 1 };
      },
      read: async () => '', write: async () => {}, list: async () => [],
    },
    agent: {
      voice: {
        capabilities: async () => ({ ok: true, value: { listen: true, speak: true, realtime: true } }),
        listen: async (language?: string) => {
          calls.push({ method: 'agent.voice.listen', args: { language } });
          return { ok: true, value: { text: '小草', language } };
        },
        finishListening: async () => ({ ok: false, code: 'not_recording' }),
        speak: async (text: string, language?: string, rate?: number) => {
          calls.push({ method: 'agent.voice.speak', args: { text, language, rate } });
          return { ok: true };
        },
        cancel: async () => { calls.push({ method: 'agent.voice.cancel' }); return { ok: true }; },
      },
      tasks: {
        start: async (input: RunAgentInput) => {
          calls.push({ method: 'agent.tasks.start', args: JSON.parse(JSON.stringify(input)) });
          activeInput = input;
          return inPage({ runId: input.runId });
        },
        get: async (runId: string) => inPage({
          runId, threadId: activeInput?.threadId ?? 'thread-one', state: 'running', sequence: 1,
          createdAt: 1, updatedAt: 1, phase: 'thinking',
        }),
        list: async options => {
          calls.push({ method: 'agent.tasks.list', args: options });
          return inPage({ tasks: [], nextCursor: 'next-task' });
        },
        events: async (request: { runId: string; afterSequence?: number }) => {
          calls.push({ method: 'agent.tasks.events', args: request });
          const input = activeInput ?? { threadId: 'thread-one', runId: request.runId, messages: [] } as RunAgentInput;
          return inPage({ events: runEvents({ ...input, runId: request.runId }), sequence: 5 });
        },
        cancel: async (runId: string) => { calls.push({ method: 'agent.tasks.cancel', args: { runId } }); },
      },
      chats: {
        create: async (input: any) => {
          calls.push({ method: 'agent.chats.create', args: JSON.parse(JSON.stringify(input)) });
          return inPage(options.create ? await options.create(input) : { ok: true, value: { chatId: input.requestId, title: input.title ?? 'New chat', createdAt: 1, updatedAt: 1, archived: false, state: 'idle' } });
        },
        creationStatus: async (input: any) => {
          calls.push({ method: 'agent.chats.creationStatus', args: JSON.parse(JSON.stringify(input)) });
          return inPage(options.status ? await options.status(input) : { ok: true, value: null });
        },
        open: async (chatId: string) => inPage({ chatId, title: 'Meal', createdAt: 1, updatedAt: 1, archived: false, state: 'idle' }),
        list: async () => inPage({ ok: true, value: { chats: [{ chatId: 'chat-one', title: 'Meal', createdAt: 1, updatedAt: 1, archived: false, state: 'idle' }] } }),
        archive: async () => {},
        delete: async () => {},
        history: async (chatId: string, options: { cursor?: string; limit?: number }) => {
          calls.push({ method: 'agent.chats.history', args: JSON.parse(JSON.stringify({ chatId, ...options })) });
          const offset = options.cursor === undefined ? 0 : historyCursors.get(options.cursor);
          if (offset === undefined) throw Object.assign(new Error('invalid opaque cursor'), { code: 'invalid_cursor' });
          const limit = options.limit ?? 50;
          const messages = history.slice(offset, offset + limit);
          const nextOffset = offset + messages.length;
          let nextCursor: string | undefined;
          if (nextOffset < history.length) {
            nextCursor = `opaque-offset-${nextOffset}-${historyCursors.size + 1}`;
            historyCursors.set(nextCursor, nextOffset);
          }
          return inPage({ messages, ...(nextCursor === undefined ? {} : { nextCursor }) });
        },
        send: async (chatId: string, input: RunAgentInput) => {
          calls.push({ method: 'agent.chats.send', args: { chatId, input: JSON.parse(JSON.stringify(input)) } });
          activeInput = input;
          return inPage({ runId: input.runId });
        },
        cancel: async () => {},
      },
    },
  };
  sandbox.__lingxiLocalAppBridge = bridge;
  runInNewContext(LOCAL_APP_SDK, sandbox);

  return {
    api: sandbox.localApp as any,
    calls,
    dispatched,
    inPage,
    setHistory(messages: unknown[]) { history = messages; },
  };
}

test('Local App SDK reads raw file chunks at explicit byte offsets starting at zero', async () => {
  const { api, calls } = createPage();
  const result = await api.files.readChunk('selected', 'log');
  assert.equal(result.bytes.byteLength, 1);
  assert.equal(result.nextOffset, null);
  await api.files.readChunk('selected', 'log', 123);
  assert.deepEqual(calls.map(call => call.args), [{ root: 'selected', path: 'log', offset: 0 }, { root: 'selected', path: 'log', offset: 123 }]);
});

test('voice dictation, explicit one-shot Agent request and readback stay separate', async () => {
  const { api: { agent }, calls } = createPage();
  assert.deepEqual(await agent.voice.capabilities(), { listen: true, speak: true, realtime: true });
  const draft = await agent.voice.listen({ language: 'zh-CN' });
  assert.deepEqual(draft, { text: '小草', language: 'zh-CN' });
  assert.deepEqual(calls, [{ method: 'agent.voice.listen', args: { language: 'zh-CN' } }]);
  const response = await agent.ask(draft.text);
  assert.equal(response.newMessages.at(-1)?.content, 'answer');
  const sent = calls.find(call => call.method === 'agent.tasks.start')!.args as RunAgentInput;
  assert.equal(sent.protocolVersion, '1.0');
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0]!.role, 'user');
  assert.equal(sent.messages[0]!.content, '小草');
  assert.equal(new Set([sent.threadId, sent.runId, sent.messages[0]!.id]).size, 3);
  assert.ok(!calls.some(call => call.method === 'agent.voice.speak'));
  await agent.voice.speak(response.newMessages.at(-1).content, { language: 'zh-CN', rate: 0.9 });
  assert.deepEqual(calls.at(-1), { method: 'agent.voice.speak', args: { text: 'answer', language: 'zh-CN', rate: 0.9 } });
  await assert.rejects(agent.voice.finishListening(), { code: 'not_recording' });
  await agent.voice.cancel();
  assert.equal(calls.at(-1)?.method, 'agent.voice.cancel');
  for (const invalid of ['', '  ', 'a\0b', '文'.repeat(90_000), { text: 'bad' }]) {
    await assert.rejects(agent.ask(invalid), { code: 'invalid_input' });
  }
  assert.equal(calls.filter(call => call.method === 'agent.tasks.start').length, 1);
});

test('live speech is separate from text requests', async () => {
  const { api: { agent }, calls } = createPage();
  assert.equal(typeof agent.voice.openRealtime, 'function');
  assert.equal(agent.voice.record, undefined);
  assert.equal(agent.voice.finishRecording, undefined);
  await assert.rejects(agent.ask('跟读', { audio: new File(['sample'], 'clip.wav') }), { code: 'unsupported_content_part' });
  assert.equal(calls.length, 0);
});

test('Local App Agent uses official RunAgentInput, ContentPart, BaseEvent and RunAgentResult', async () => {
  const page = createPage();
  const photo = await page.api.agent.file(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'photo.png', { type: 'image/png' }));
  const input: RunAgentInput = page.inPage({
    threadId: 'thread-one', runId: 'run-one',
    messages: [{ id: 'user-one', role: 'user', content: [{ type: 'text', text: 'Inspect this.' }, photo] }],
  });
  const result = await page.api.agent.run(input);

  const start = page.calls.find(call => call.method === 'agent.tasks.start');
  assert.ok(start);
  const sentInput = start.args as RunAgentInput;
  assert.equal(sentInput.runId, input.runId);
  assert.equal(sentInput.threadId, input.threadId);
  assert.equal(sentInput.protocolVersion, '1.0');
  assert.deepEqual(sentInput.tools, []);
  assert.deepEqual(sentInput.context, []);
  assert.deepEqual(sentInput.state, {});
  assert.equal(sentInput.forwardedProps?.['com.lingxi.localApp']?.version, 1);
  const sentPart = (sentInput.messages[0]!.content as Array<{ type: string; source?: { type: string; value: string; mimeType?: string }; metadata?: Record<string, unknown> }>)[1]!;
  assert.equal(sentPart.type, 'image');
  assert.equal(sentPart.source?.type, 'data');
  assert.equal(sentPart.source?.value, 'iVBORw==');
  assert.equal(sentPart.source?.mimeType, 'image/png');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    result: 'answer',
    newMessages: [{ id: 'assistant-1', role: 'assistant', content: 'answer' }],
  });

  const delivered: BaseEvent[] = [];
  const stop = page.api.agent.tasks.subscribe(input.runId, (event: BaseEvent) => delivered.push(event));
  await new Promise(resolve => setTimeout(resolve, 25));
  stop();
  assert.deepEqual(delivered.map(event => event.type), ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'RUN_FINISHED']);
  assert.equal(page.calls.some(call => call.method === 'agent.tasks.events'), true);
  assert.equal(page.api.agent.answer, undefined);
  assert.equal(page.api.agent.tasks.state, undefined);
});

test('cold AbstractAgent reconnect reads standard event history without issuing a start', async () => {
  const page = createPage();
  const client = page.api.agent.createClient({ threadId: 'thread-one' });
  const result = await client.connectAgent({ runId: 'existing-run' });
  assert.equal(result.result, 'answer');
  assert.equal(result.newMessages[0]?.role, 'assistant');
  assert.equal(page.calls.some(call => call.method === 'agent.tasks.start'), false);
  assert.equal(page.calls.filter(call => call.method === 'agent.tasks.events').length, 1);
});

test('persistent chat uses canonical chat resources and standard Message history', async () => {
  const page = createPage();
  const chat = await page.api.agent.chats.create({ requestId: '11111111-1111-4111-8111-111111111111', title: 'Meal' });
  const userMessage = page.inPage({ id: 'user-chat-1', role: 'user', content: 'hello' });
  page.setHistory([userMessage]);
  const history = await chat.history(page.inPage({ limit: 25 }));
  assert.equal(history.messages[0]?.id, 'user-chat-1');
  const input = page.inPage({ threadId: chat.id, runId: 'chat-run-1', messages: [userMessage] });
  const result = await chat.send(input);
  assert.equal(result.result, 'answer');
  const sent = page.calls.find(call => call.method === 'agent.chats.send');
  assert.ok(sent);
  assert.equal((sent.args as { chatId: string }).chatId, chat.id);
  assert.equal(((sent.args as { input: RunAgentInput }).input).threadId, chat.id);
  assert.equal(page.api.agent.tasks.state, undefined);
});

test('chat subscription resumes from the last opaque page cursor and deduplicates its replay', async () => {
  const page = createPage();
  const chat = await page.api.agent.chats.create(page.inPage({ requestId: '22222222-2222-4222-8222-222222222222', title: 'History' }));
  const existing = Array.from({ length: 60 }, (_, index) => page.inPage({
    id: `message-${index}`, role: 'user', content: `message ${index}`,
  }));
  page.setHistory(existing);
  const delivered: string[] = [];
  const stop = chat.subscribe(message => delivered.push(message.id));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(delivered.length, 60);

  const appended = page.inPage({ id: 'message-appended', role: 'user', content: 'new message' });
  page.setHistory([...existing, appended]);
  await new Promise(resolve => setTimeout(resolve, 1100));
  stop();

  assert.equal(delivered.filter(id => id === 'message-appended').length, 1);
  assert.equal(new Set(delivered).size, 61);
  const historyCalls = page.calls.filter(call => call.method === 'agent.chats.history');
  assert.deepEqual(historyCalls.map(call => (call.args as { cursor?: string }).cursor), [undefined, 'opaque-offset-50-1', 'opaque-offset-50-1']);
  assert.equal(page.dispatched.some(event => event.type === 'localApp:chat-history-error'), false);
});


test('Chat receipts persist before dispatch, survive a page restart and never replay automatically', async () => {
  const db = chatCreationIndexedDb();
  const input = { requestId: 'a1111111-1111-4111-8111-111111111111', title: '  exact  ' };
  const name = 'lingxi-local-app-chat-creates-test-app-revision-1';
  let calls = 0;
  const first = createPage({ db, create: async value => {
    calls++;
    assert.deepEqual(db.record(name, input.requestId).options, input);
    assert.equal(db.record(name, input.requestId).state, 'pending');
    return { ok: false, error: { code: 'host_unavailable', message: 'disconnected' } };
  }});
  await assert.rejects(first.api.agent.chats.create(input), { code: 'host_unavailable', requestId: input.requestId });
  assert.equal(calls, 1);
  const second = createPage({ db });
  assert.deepEqual(JSON.parse(JSON.stringify(await second.api.agent.chats.pendingCreations())), [{ ...input, state: 'pending' }]);
  assert.equal(second.calls.some(call => call.method === 'agent.chats.create'), false);
  assert.equal(await second.api.agent.chats.creationStatus(input), null);
  await assert.rejects(second.api.agent.chats.forgetCreation(input.requestId), { code: 'chat_creation_unresolved' });
  const chat = await second.api.agent.chats.create(input);
  assert.equal(chat.id, input.requestId);
  assert.equal(db.record(name, input.requestId).state, 'accepted');
  await second.api.agent.chats.forgetCreation(input.requestId);
  assert.equal(db.record(name, input.requestId), undefined);
});

test('Chat receipt serialization deduplicates simultaneous requests and isolates app revision', async () => {
  const db = chatCreationIndexedDb();
  const input = { requestId: 'b2222222-2222-4222-8222-222222222222', title: 'Plan' };
  const page = createPage({ db });
  const handles = await Promise.all([page.api.agent.chats.create(input), page.api.agent.chats.create(input)]);
  assert.deepEqual(handles.map(handle => handle.id), [input.requestId, input.requestId]);
  assert.equal(page.calls.filter(call => call.method === 'agent.chats.create').length, 1);
  await assert.rejects(page.api.agent.chats.create({ ...input, title: ' Plan ' }), { code: 'chat_create_conflict' });
  const otherRevision = createPage({ db, revision: 2 });
  const otherApp = createPage({ db, host: 'other-app' });
  assert.deepEqual(JSON.parse(JSON.stringify(await otherRevision.api.agent.chats.pendingCreations())), []);
  assert.deepEqual(JSON.parse(JSON.stringify(await otherApp.api.agent.chats.pendingCreations())), []);
});

test('Chat receipt storage failure prevents dispatch; definitive failures can be forgotten', async () => {
  const db = chatCreationIndexedDb();
  const input = { requestId: 'c3333333-3333-4333-8333-333333333333' };
  db.failNextTransaction();
  const page = createPage({ db, create: async () => ({ ok: false, error: { code: 'chat_create_deleted', message: 'deleted' } }) });
  await assert.rejects(page.api.agent.chats.create(input), { code: 'storage_unavailable' });
  assert.equal(page.calls.filter(call => call.method === 'agent.chats.create').length, 0);
  await assert.rejects(page.api.agent.chats.create(input), { code: 'chat_create_deleted' });
  assert.deepEqual(JSON.parse(JSON.stringify(await page.api.agent.chats.pendingCreations())), [{ ...input, state: 'deleted' }]);
  await page.api.agent.chats.forgetCreation(input.requestId);
  assert.deepEqual(JSON.parse(JSON.stringify(await page.api.agent.chats.pendingCreations())), []);
});

test('Chat receipt capacity fails before dispatch and is released only by explicit forgetting', async () => {
  const page = createPage();
  const requestId = (index: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`;
  for (let index = 0; index < 64; index++) await page.api.agent.chats.create({ requestId: requestId(index) });
  await assert.rejects(page.api.agent.chats.create({ requestId: requestId(64) }), { code: 'storage_full' });
  assert.equal(page.calls.filter(call => call.method === 'agent.chats.create').length, 64);
  await page.api.agent.chats.forgetCreation(requestId(0));
  assert.equal((await page.api.agent.chats.create({ requestId: requestId(64) })).id, requestId(64));
});

test('concurrent pages reserve the same original input without overwriting receipts', async () => {
  const db = chatCreationIndexedDb();
  const first = createPage({ db }), second = createPage({ db });
  const input = { requestId: 'abcdefab-cdef-4abc-8def-abcdefabcdef', title: 'shared' };
  const [one, two] = await Promise.all([first.api.agent.chats.create(input), second.api.agent.chats.create(input)]);
  assert.equal(one.id, input.requestId);
  assert.equal(two.id, input.requestId);
  assert.deepEqual(JSON.parse(JSON.stringify(await first.api.agent.chats.pendingCreations())), [{ ...input, state: 'accepted' }]);
});
