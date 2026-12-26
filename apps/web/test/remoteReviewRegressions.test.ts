import './support/remoteSharedUi';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { transpileModule, JsxEmit, ModuleKind, ScriptTarget } from 'typescript';
import test from 'node:test';
import { createElement, useState, type ReactNode } from 'react';
import { DEFAULT_RTDB_URL, ManualClock } from '@lingxi/bridge-client/remote';
import type { MessageDto } from '@lingxi/bridge-client';
import { Composer } from '../src/remote/Composer';
import { remoteRtdbConfig } from '../src/remote/env';
import { Files } from '../src/remote/Files';
import { SessionView } from '../src/remote/SessionView';
import type { RemoteClient } from '../src/remote/remoteClient';
import { SessionController, questionAnswers, type SessionIo } from '../src/remote/remoteClient';

const { create, act } = createRequire(import.meta.url)('react-test-renderer');
function imageFixture() {
  return new Blob([Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bK1sAAAAASUVORK5CYII=', 'base64'))], { type: 'image/png' });
}
const noPending = { permissions: [], questions: [], computer_access: [] };
const message = (text: string): MessageDto => ({ role: 'assistant', blocks: [{ type: 'text', text }] });

test('emulated sign-in uses local computer presence, and production ignores emulator settings', () => {
  const emulatedAuth = { VITE_AUTH_EMULATOR_URL: 'http://127.0.0.1:9909', VITE_FIREBASE_PROJECT_ID: 'demo-lingxi-test' };
  assert.deepEqual(remoteRtdbConfig({ ...emulatedAuth, DEV: true }), {
    databaseUrl: 'http://127.0.0.1:9000', namespace: 'demo-lingxi-test-default-rtdb',
  });
  const dedicated = { ...emulatedAuth, VITE_REMOTE_RTDB_URL: 'http://127.0.0.1:9011' };
  assert.deepEqual(remoteRtdbConfig({ ...dedicated, DEV: true }), {
    databaseUrl: 'http://127.0.0.1:9011', namespace: 'demo-lingxi-test-default-rtdb',
  });
  assert.deepEqual(remoteRtdbConfig({ ...dedicated, DEV: false }), { databaseUrl: DEFAULT_RTDB_URL });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('a delayed file listing preserves a receipt uploaded after the listing started', async () => {
  const listing = deferred<any[]>();
  const receipt = { transfer_id: 'ab'.repeat(16), ref: 'ab'.repeat(16), session_id: 's', name: 'new.bin', size: 0, sha256: '0'.repeat(64) };
  const client = { listFilesPage: async () => ({ files: await listing.promise }), uploadFile: async () => receipt } as unknown as RemoteClient;
  let renderer: any;
  await act(async () => { renderer = create(createElement(Files, { client, session: 's', locale: 'en', disabled: false, onAttach() {} })); });
  try {
    assert.equal(renderer.root.findAllByType('summary').length, 0);
    assert.equal(renderer.root.findAllByType('ul').length, 0);
    await act(async () => { renderer.root.findByType('input').props.onChange({ target: { files: [new File([], 'new.bin')], value: '' } }); });
    assert.equal(renderer.root.findAllByType('li').length, 1);
    await act(async () => { listing.resolve([]); await listing.promise; });
    assert.equal(renderer.root.findAllByType('li').length, 1);
  } finally { await act(async () => renderer.unmount()); }
});
test('an empty file page still offers the next page and deduplicates receipts', async () => {
  const seen: Array<string | undefined> = [];
  const ref = 'ab'.repeat(16);
  const receipt = { transfer_id: ref, ref, session_id: 's', name: 'new.bin', size: 0, sha256: '0'.repeat(64) };
  const client = { listFilesPage: async (_session: string, after?: string) => {
    seen.push(after);
    return after ? { files: [receipt, receipt] } : { files: [], next: ref };
  } } as unknown as RemoteClient;
  let renderer: any;
  await act(async () => { renderer = create(createElement(Files, { client, session: 's', locale: 'en', disabled: false, onAttach() {} })); });
  try {
    const more = () => renderer.root.findAllByType('button').find((button: any) => button.children.includes('Load more files'));
    await act(async () => { more().props.onClick(); });
    assert.deepEqual(seen, [undefined, ref]);
    assert.equal(more(), undefined);
    assert.equal(renderer.root.findAllByType('li').length, 1);
  } finally { await act(async () => renderer.unmount()); }
});
function historyController() {
  const histories: ReturnType<typeof deferred<{ messages: MessageDto[]; first_index: number; has_more: boolean }>>[] = [];
  const io: SessionIo = {
    request: (async (method: string) => {
      if (method !== 'session.history') return {};
      const pending = deferred<{ messages: MessageDto[]; first_index: number; has_more: boolean }>();
      histories.push(pending);
      return pending.promise;
    }) as SessionIo['request'],
    notify() {}, clock: new ManualClock(),
  };
  const controller = new SessionController('s', io, () => true);
  const snapshot = (epoch: string, text: string, first: number) => {
    controller.handleSnapshot({ session_id: 's', phase: 'begin', epoch, first_message_index: first, session_mode: 'code' });
    controller.handleSnapshot({ session_id: 's', phase: 'messages', messages: [message(text)] });
    controller.handleSnapshot({ session_id: 's', phase: 'end', cursor: { epoch, seq: 0 }, pending: noPending, turn: { running: false } });
  };
  return { controller, histories, snapshot };
}

test('a delayed older-history page cannot corrupt a reset snapshot', async () => {
  const { controller, histories, snapshot } = historyController();
  snapshot('old', 'old tail', 100);
  const old = controller.loadOlder();
  controller.handleReset();
  snapshot('new', 'new tail', 50);
  histories[0]!.resolve({ messages: [message('OLD HISTORY')], first_index: 0, has_more: false });
  await old;
  assert.deepEqual(controller.getState().transcript.conversation.items.map((item) => item.type === 'narration' ? item.text : item.type), ['new tail']);
  assert.equal(controller.getState().hasOlder, true);
});

test('a stale history rejection cannot release the loading state of a newer request', async () => {
  const { controller, histories, snapshot } = historyController();
  snapshot('old', 'old tail', 100);
  const old = controller.loadOlder();
  controller.handleReset();
  snapshot('new', 'new tail', 50);
  const current = controller.loadOlder();
  histories[0]!.reject(new Error('old request ended late'));
  await old;
  assert.equal(controller.getState().loadingOlder, true);
  histories[1]!.resolve({ messages: [message('NEW HISTORY')], first_index: 0, has_more: false });
  await current;
  assert.equal(controller.getState().loadingOlder, false);
  assert.deepEqual(controller.getState().transcript.conversation.items.map((item) => item.type === 'narration' ? item.text : item.type), ['NEW HISTORY', 'new tail']);
});

test('question text that names an Object prototype property is still sent as an own answer', () => {
  const request = { request_id: 1, questions: [{ question: '__proto__', header: 'Pick', multi_select: false, options: [{ label: 'APPLE', description: '' }] }] };
  const result = questionAnswers(request, new Map([['__proto__', ['APPLE']]]), new Map());
  assert.equal(Object.prototype.hasOwnProperty.call(result, '__proto__'), true);
  assert.equal(JSON.stringify(result), '{"__proto__":"APPLE"}');
});

test('a text follow-up while running preserves the prepared image draft for the next idle send', async () => {
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = (async () => ({ width: 128, height: 128, close() {} })) as typeof createImageBitmap;
  const sent: Array<{ text: string; images: unknown[] }> = [];
  const props = { locale: 'en' as const, disabled: false, onStop() {}, onSend(text: string, images: unknown[]) { sent.push({ text, images }); return true; } };
  let renderer: any;
  try {
    await act(async () => { renderer = create(createElement(Composer, { ...props, running: false })); });
    await act(async () => { await renderer.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [imageFixture()] } }); });
    assert.equal(renderer.root.findAllByType('img').length, 1);
    await act(async () => { renderer.update(createElement(Composer, { ...props, running: true })); });
    await act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value: 'follow-up' } }); });
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.deepEqual(sent, [{ text: 'follow-up', images: [] }]);
    assert.equal(renderer.root.findAllByType('img').length, 1, 'the unsent image must remain in the composer');
    await act(async () => { renderer.update(createElement(Composer, { ...props, running: false })); });
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.images.length, 1);
    assert.equal(renderer.root.findAllByType('img').length, 0);
  } finally {
    if (renderer) act(() => renderer.unmount());
    globalThis.createImageBitmap = original;
  }
});

test('a rejected remote admission preserves the original text and prepared image', async () => {
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = (async () => ({ width: 128, height: 128, close() {} })) as typeof createImageBitmap;
  const text = 'unpaired: \ud800 and original text';
  let renderer: any;
  try {
    await act(async () => { renderer = create(createElement(Composer, {
      locale: 'en', disabled: false, running: false, onStop() {}, onSend: () => false,
    })); });
    await act(async () => { await renderer.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [imageFixture()] } }); });
    await act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value: text } }); });
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.equal(renderer.root.findByType('textarea').props.value, text);
    assert.equal(renderer.root.findAllByType('img').length, 1);
    assert.equal(renderer.root.findAllByProps({ role: 'alert' }).length, 0);
  } finally {
    if (renderer) act(() => renderer.unmount());
    globalThis.createImageBitmap = original;
  }
});

test('a mode conflict between render and send retains the session file attachment and text', async () => {
  const originalDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } as unknown as Document;
  const { controller, snapshot } = historyController();
  snapshot('e1', 'base', 0);
  controller.activate = () => {};
  controller.deactivate = () => {};
  const receipt = { transfer_id: 'ab'.repeat(16), ref: 'ab'.repeat(16), session_id: 's', name: 'kept.bin', size: 0, sha256: '0'.repeat(64) };
  const state = { sessions: [], bots: [] };
  const client = {
    session: () => controller, getState: () => state, subscribe: () => () => {}, botOfThread: () => undefined,
    models: async () => ({ models: [], current: '' }), listFilesPage: async () => ({ files: [] }), uploadFile: async () => receipt,
  } as unknown as RemoteClient;
  let renderer: any;
  const text = 'keep \ud800';
  try {
    await act(async () => { renderer = create(createElement(SessionView, {
      locale: 'en', client, sessionId: 's', connection: { phase: 'ready', hostId: 'h', transport: 'webrtc', attempt: 0, everReady: true },
      deviceName: 'browser', onBack() {},
    })); });
    const fileInput = renderer.root.findAllByProps({ type: 'file' })[0];
    await act(async () => { fileInput.props.onChange({ target: { files: [new File([], 'kept.bin')], value: '' } }); });
    await act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value: text } }); });
    assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Remove file' }).length, 1);
    await act(async () => {
      controller.handleSnapshot({ session_id: 's', phase: 'begin', epoch: 'e2', first_message_index: 0, session_mode: 'chat' });
      renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    });
    assert.equal(renderer.root.findByType('textarea').props.value, text);
    assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Remove file' }).length, 1);
    const dismissLabel = 'Dismiss send failure notification';
    const notice = () => renderer.root.findByProps({ className: 'send-failure-notice' });
    assert.deepEqual(notice().findByProps({ role: 'alert' }).children, ['Not sent']);
    await act(async () => { renderer.root.findByProps({ 'aria-label': dismissLabel }).props.onClick(); });
    assert.equal(renderer.root.findAllByProps({ 'aria-label': dismissLabel }).length, 0);
    assert.deepEqual(notice().findByProps({ role: 'alert' }).children, []);
    assert.equal(renderer.root.findByType('textarea').props.value, text);
    assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Remove file' }).length, 1);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    globalThis.document = originalDocument;
  }
});

test('adding a fifth file keeps the four existing draft attachments', async () => {
  const originalDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } as unknown as Document;
  const { controller, snapshot } = historyController();
  snapshot('e1', 'base', 0);
  controller.activate = () => {};
  controller.deactivate = () => {};
  const receipts = Array.from({ length: 5 }, (_, index) => ({
    transfer_id: String(index).repeat(32), ref: String(index).repeat(32), session_id: 's',
    name: `file-${index}.txt`, size: 0, sha256: '0'.repeat(64),
  }));
  const state = { sessions: [], bots: [] };
  const client = {
    session: () => controller, getState: () => state, subscribe: () => () => {}, botOfThread: () => undefined,
    models: async () => ({ models: [], current: '' }), listFilesPage: async () => ({ files: receipts }),
  } as unknown as RemoteClient;
  let renderer: any;
  try {
    await act(async () => { renderer = create(createElement(SessionView, {
      locale: 'en', client, sessionId: 's', connection: { phase: 'ready', hostId: 'h', transport: 'webrtc', attempt: 0, everReady: true },
      deviceName: 'browser', onBack() {},
    })); });
    const attachButtons = () => renderer.root.findAllByType('button').filter((button: any) => button.children.includes('Attach'));
    assert.equal(attachButtons().length, 5);
    for (let index = 0; index < 4; index += 1) {
      await act(async () => { attachButtons()[index].props.onClick(); });
    }
    assert.equal(attachButtons()[4].props.disabled, true);
    // Even a late callback cannot evict an existing attachment.
    await act(async () => { attachButtons()[4].props.onClick(); });
    const removed = renderer.root.findAllByProps({ 'aria-label': 'Remove file' });
    assert.deepEqual(removed.map((button: any) => button.parent.findByType('span').props.title), receipts.slice(0, 4).map(file => file.name));
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    globalThis.document = originalDocument;
  }
});

test('a turn starting between render and send retains files for the next idle turn', async () => {
  const originalDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } as unknown as Document;
  const calls: Array<{ method: string; params: any }> = [];
  const controller = new SessionController('s', {
    request: (async (method: string, params: unknown) => { calls.push({ method, params }); return { turn_id: 1 }; }) as SessionIo['request'],
    notify() {}, clock: new ManualClock(),
  }, () => true);
  controller.handleSnapshot({ session_id: 's', phase: 'begin', epoch: 'e1', first_message_index: 0, session_mode: 'code' });
  controller.handleSnapshot({ session_id: 's', phase: 'end', cursor: { epoch: 'e1', seq: 0 }, pending: noPending, turn: { running: false } });
  controller.activate = () => {};
  controller.deactivate = () => {};
  const receipt = { transfer_id: 'ab'.repeat(16), ref: 'ab'.repeat(16), session_id: 's', name: 'kept.bin', size: 0, sha256: '0'.repeat(64) };
  const state = { sessions: [], bots: [] };
  const client = {
    session: () => controller, getState: () => state, subscribe: () => () => {}, botOfThread: () => undefined,
    models: async () => ({ models: [], current: '' }), listFilesPage: async () => ({ files: [] }), uploadFile: async () => receipt,
  } as unknown as RemoteClient;
  let renderer: any;
  try {
    await act(async () => { renderer = create(createElement(SessionView, {
      locale: 'en', client, sessionId: 's', connection: { phase: 'ready', hostId: 'h', transport: 'webrtc', attempt: 0, everReady: true },
      deviceName: 'browser', onBack() {},
    })); });
    const fileInput = renderer.root.findAllByProps({ type: 'file' })[0];
    await act(async () => { fileInput.props.onChange({ target: { files: [new File([], 'kept.bin')], value: '' } }); });
    await act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value: 'keep this' } }); });
    await act(async () => {
      controller.handleEvent({ seq: 1, record: { type: 'event', event: { type: 'turn_started', turn_id: 1 } } });
      renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
    });
    assert.equal(renderer.root.findByType('textarea').props.value, 'keep this');
    assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Remove file' }).length, 1);
    assert.equal(calls.filter(call => call.method === 'prompt.send').length, 0);
    // Once the running state has rendered, a text-only follow-up can proceed
    // without consuming the file attachment.
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.equal(calls.filter(call => call.method === 'prompt.send').length, 1);
    assert.equal(calls.find(call => call.method === 'prompt.send')!.params.file_refs, undefined);
    assert.equal(renderer.root.findAllByProps({ 'aria-label': 'Remove file' }).length, 1);
    assert.equal(renderer.root.findByProps({ type: 'submit' }).props.disabled, true,
      'a file alone cannot be sent until the turn is idle');
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    globalThis.document = originalDocument;
  }
});

test('overflow while a snapshot is assembling requests a fresh base instead of skipping live records', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const controller = new SessionController('s', {
    request: (async (method: string, params: unknown) => {
      requests.push({ method, params });
      return { mode: 'snapshot', epoch: 'e1' };
    }) as SessionIo['request'],
    notify() {}, clock: new ManualClock(),
  }, () => true);
  controller.activate();
  await Promise.resolve();
  controller.handleSnapshot({ session_id: 's', phase: 'begin', epoch: 'e1', first_message_index: 0, session_mode: 'code' });
  for (let seq = 1; seq <= 5001; seq++) controller.handleEvent({ seq, record: { type: 'event', event: { type: 'text_delta', text: 'x' } } });
  controller.handleSnapshot({ session_id: 's', phase: 'end', cursor: { epoch: 'e1', seq: 0 }, pending: noPending, turn: { running: true } });
  await Promise.resolve();
  assert.equal(requests.filter((request) => request.method === 'session.attach').length, 2);
  assert.deepEqual(requests.at(-1)!.params, { session_id: 's' }, 'resynchronization cannot resume beyond a record we dropped');
  assert.equal(controller.getState().status, 'loading');
  controller.deactivate();
});

test('a snapshot whose cursor covers the overflow does not need another attach', async () => {
  const requests: string[] = [];
  const controller = new SessionController('s', {
    request: (async (method: string) => { requests.push(method); return { mode: 'snapshot', epoch: 'e1' }; }) as SessionIo['request'],
    notify() {}, clock: new ManualClock(),
  }, () => true);
  controller.activate();
  await Promise.resolve();
  controller.handleSnapshot({ session_id: 's', phase: 'begin', epoch: 'e1', first_message_index: 0, session_mode: 'code' });
  for (let seq = 1; seq <= 5001; seq++) controller.handleEvent({ seq, record: { type: 'event', event: { type: 'text_delta', text: 'x' } } });
  controller.handleSnapshot({ session_id: 's', phase: 'end', cursor: { epoch: 'e1', seq: 5001 }, pending: noPending, turn: { running: false } });
  await Promise.resolve();
  assert.equal(requests.filter((method) => method === 'session.attach').length, 1);
  assert.equal(controller.getState().status, 'live');
  controller.deactivate();
});

test('starting a turn during image preparation does not drop or prematurely send that draft', async () => {
  const original = globalThis.createImageBitmap;
  const bitmap = deferred<ImageBitmap>();
  globalThis.createImageBitmap = (() => bitmap.promise) as typeof createImageBitmap;
  const sent: Array<{ text: string; images: unknown[] }> = [];
  const props = { locale: 'en' as const, disabled: false, onStop() {}, onSend(text: string, images: unknown[]) { sent.push({ text, images }); return true; } };
  let renderer: any;
  try {
    await act(async () => { renderer = create(createElement(Composer, { ...props, running: false })); });
    await act(async () => { renderer.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [imageFixture()] } }); });
    await act(async () => { renderer.update(createElement(Composer, { ...props, running: true })); });
    await act(async () => { renderer.root.findByType('textarea').props.onChange({ target: { value: 'follow-up' } }); });
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.equal(sent.length, 0, 'image preparation must finish before the composer submits');
    await act(async () => { bitmap.resolve({ width: 128, height: 128, close() {} } as ImageBitmap); await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.equal(renderer.root.findAllByType('img').length, 1);
    await act(async () => { renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.deepEqual(sent, [{ text: 'follow-up', images: [] }]);
    assert.equal(renderer.root.findAllByType('img').length, 1);
  } finally {
    if (renderer) act(() => renderer.unmount());
    globalThis.createImageBitmap = original;
  }
});

test('the actual remote route remounts session state for a different session or account', async () => {
  // Run the real routing component with connector and leaf-view boundaries
  // substituted. Its element keys must isolate stateful session descendants.
  let requestedRoute: string | undefined;
  let openSession: (id: string) => void;
  const statefulSession = ({ sessionId }: { sessionId: string }) => {
    const [draft, setDraft] = useState('');
    return createElement('input', { value: draft, 'data-session': sessionId, onChange: (event: { target: { value: string } }) => setDraft(event.target.value) });
  };
  const hooks = {
    getDeviceKeys: () => ({}), supportsRemoteCrypto: async () => true,
    useConnectionState: () => ({ phase: 'ready' }),
    useHosts: () => ({ hosts: [] }), usePersistentPairing: () => true, usePins: () => [],
    useRemoteHost: () => ({ connection: {}, client: {} }), useRtdb: () => ({}),
  };
  const require = createRequire(import.meta.url);
  const transpiled = transpileModule(readFileSync(new URL('../src/pages/RemotePage.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { jsx: JsxEmit.ReactJSX, module: ModuleKind.CommonJS, target: ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} as { default: (props: any) => ReturnType<typeof createElement> } };
  const substitute = (specifier: string): unknown => {
    if (specifier === '../remote/useRemote') return hooks;
    if (specifier === '../remote/SessionView') return { SessionView: statefulSession };
    if (specifier === '../remote/Bots') return { BotList: () => null, BotPage: () => null };
    if (specifier === '../remote/ConnectionScreen') return { ConnectionScreen: () => null };
    if (specifier === '../remote/HostList') return { HostList: ({ children }: { children: ReactNode }) => children };
    if (specifier === '../remote/LocalApps') return { LocalApps: () => null };
    if (specifier === '../remote/DecisionSettings') return { DecisionSettings: () => null };
    if (specifier === '../remote/ProviderCompactSettings') return { ProviderCompactSettings: () => null };
    if (specifier === '../remote/SessionList') return { SessionList: ({ onOpen }: { onOpen(id: string): void }) => { openSession = onOpen; return null; } };
    if (specifier === '../remote/deviceKey') return { browserDeviceName: () => 'Test Browser' };
    if (specifier === '../remote/remote.css') return {};
    if (specifier === '../app/router') return {
      ...require('../src/app/router.ts'),
      navigateTo(route: string) { requestedRoute = route; },
    };
    if (specifier === '../remote/strings') return require('../src/remote/strings.ts');
    return require(specifier);
  };
  new Function('require', 'module', 'exports', transpiled)(substitute, module, module.exports);
  const RemotePage = module.exports.default;
  const originalWindow = globalThis.window;
  globalThis.window = { location: { pathname: '/remote/host/session-a' } } as Window & typeof globalThis;
  let renderer: any;
  const props = { locale: 'en', route: '/remote/host/session-a', user: { uid: 'user-a' } };
  try {
    await act(async () => { renderer = create(createElement(RemotePage, props)); });
    await act(async () => { renderer.root.findByType('input').props.onChange({ target: { value: 'session-a private draft' } }); });
    await act(async () => { renderer.update(createElement(RemotePage, { ...props, locale: 'zh' })); });
    assert.equal(renderer.root.findByType('input').props.value, 'session-a private draft', 'ordinary parent rerenders retain the draft');
    openSession!('session-b');
    assert.equal(requestedRoute, '/remote/host/session-b');
    await act(async () => { renderer.update(createElement(RemotePage, { ...props, route: requestedRoute })); });
    assert.equal(renderer.root.findByType('input').props.value, '', 'another session cannot inherit the old draft');
    await act(async () => { renderer.root.findByType('input').props.onChange({ target: { value: 'user-a private draft' } }); });
    await act(async () => { renderer.update(createElement(RemotePage, { ...props, route: '/remote/host/session-b', user: { uid: 'user-b' } })); });
    assert.equal(renderer.root.findByType('input').props.value, '', 'another account cannot inherit the session state');
  } finally {
    if (renderer) act(() => renderer.unmount());
    globalThis.window = originalWindow;
  }
});

test('the actual remote host hook never exposes a client from the previous route or account', async () => {
  const require = createRequire(import.meta.url);
  let nextConnection = 0;
  class Connection {
    readonly number = ++nextConnection;
    readonly state: { hostId: string };
    constructor(readonly deps: { uid: string; hostId: string; rtdb: object }) { this.state = { hostId: deps.hostId }; }
    start() {} stop() {} nudge() {}
  }
  class Client { constructor(readonly connection: Connection) {} dispose() {} }
  const substitute = (specifier: string): unknown => {
    if (specifier === 'react') return require('react');
    if (specifier === '@lingxi/bridge-client/remote') return {};
    if (specifier === '../app/firebase') return { auth: {} };
    if (specifier === './deviceKey') return { DeviceKeys: class {}, browserDeviceStore: () => undefined };
    if (specifier === './env') return { browserStorage: () => undefined, forceTunnelRequested: () => false };
    if (specifier === './peerLink') return { browserPeerConnectionFactory: () => undefined };
    if (specifier === './remoteClient') return { RemoteClient: Client };
    if (specifier === './tunnelMemory') return { TunnelMemory: class {} };
    if (specifier === './viewerConnection') return { ViewerConnection: Connection };
    if (specifier === './text' || specifier === './visibleSubscription') return {};
    throw new Error(`unexpected hook dependency: ${specifier}`);
  };
  const transpiled = transpileModule(readFileSync(new URL('../src/remote/useRemote.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} as { useRemoteHost: (uid: string, rtdb: any, hostId: string) => any } };
  new Function('require', 'module', 'exports', transpiled)(substitute, module, module.exports);
  const observations: Array<{ expected: string; actual: string | undefined; expectedRtdb: object; actualRtdb: object | undefined }> = [];
  const Probe = ({ uid, rtdb, hostId }: { uid: string; rtdb: object; hostId: string }) => {
    const remote = module.exports.useRemoteHost(uid, rtdb, hostId);
    const deps = remote?.client.connection.deps;
    observations.push({ expected: `${uid}/${hostId}`, actual: deps && `${deps.uid}/${deps.hostId}`, expectedRtdb: rtdb, actualRtdb: deps?.rtdb });
    return null;
  };
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = { location: { search: '' }, addEventListener() {}, removeEventListener() {} } as unknown as Window & typeof globalThis;
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } as unknown as Document;
  let renderer: any;
  const first = {}, second = {};
  try {
    await act(async () => { renderer = create(createElement(Probe, { uid: 'u1', hostId: 'a', rtdb: first })); });
    await act(async () => { renderer.update(createElement(Probe, { uid: 'u1', hostId: 'b', rtdb: first })); });
    await act(async () => { renderer.update(createElement(Probe, { uid: 'u2', hostId: 'b', rtdb: first })); });
    await act(async () => { renderer.update(createElement(Probe, { uid: 'u2', hostId: 'b', rtdb: second })); });
    assert.equal(observations.filter((item) => item.actual !== undefined).length >= 4, true);
    for (const item of observations) {
      if (item.actual === undefined) continue;
      assert.equal(item.actual, item.expected, 'a render cannot expose the last route or account client before effects replace it');
      assert.equal(item.actualRtdb, item.expectedRtdb, 'replacing the account database fences the prior client too');
    }
  } finally {
    if (renderer) act(() => renderer.unmount());
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});
