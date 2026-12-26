import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { JsxEmit, ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import type { RemoteClient } from '../src/remote/remoteClient';
import { reactTestRenderer, scenario } from './support/workspacePage';

scenario('remote read polls once at mount, coalesces real activity, and respects visibility and connectivity', async () => {
  const source = new URL('../src/inbox/RemoteRead.tsx', import.meta.url);
  const require = createRequire(source);
  const { outputText } = transpileModule(readFileSync(source, 'utf8'), {
    fileName: source.pathname, compilerOptions: { target: ScriptTarget.ES2020, module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX },
  });
  const calls: string[] = [];
  let release!: () => void;
  class Reader {
    startOutbox() {}
    close() {}
    async get(key: string) {
      calls.push(key);
      if (calls.length === 1) await new Promise<void>(resolve => { release = resolve; });
      return { ref: { generation: 1, conversationId: 'test' }, readThrough: 10, sourceCursor: 10 };
    }
  }
  const mocks: Record<string, unknown> = {
    '../app/firebase': { auth: { currentUser: { uid: 'test' } } },
    './session': { webInboxRequest() {} },
    '../../../../packages/inbox/controller': { InboxController: Reader },
    '../../../../packages/inbox/contracts': { inboxKey: ({ sourceId }: { sourceId: string }) => sourceId, isUnread: () => false },
    '../../../../packages/inbox/visibility': {
      durableReadFrontier: () => ({ advance() {}, close() {} }), observeTranscript: () => () => {},
    },
  };
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = Object.assign(new EventTarget(), { setInterval: () => 1, clearInterval() {} });
  const network = { onLine: true };
  const mod = {} as typeof import('../src/inbox/RemoteRead');
  new Function('exports', 'require', 'window', 'document', 'location', 'navigator', outputText)(
    mod, (id: string) => id in mocks ? mocks[id] : require(id), window, document, { search: '' }, network,
  );
  const common = { sessionId: 'test', hostId: 'host', locale: 'zh', client: {} as RemoteClient, scroller: { current: {} as HTMLElement } };
  const render = (cursor: number, sourceId = 'one', live = true) =>
    createElement(mod.RemoteRead, { ...common, live, activityJson: JSON.stringify({ sourceId, cursor }) });
  const { act, create } = reactTestRenderer();
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(render(1)); });
  assert.deepEqual(calls, ['one']);
  await act(async () => { tree.update(render(2)); });
  await act(async () => { tree.update(render(3)); });
  await act(async () => { release(); });
  assert.deepEqual(calls, ['one', 'one']);
  await act(async () => { tree.update(render(4, 'two')); });
  assert.deepEqual(calls, ['one', 'one', 'two']);
  document.visibilityState = 'hidden';
  await act(async () => { tree.update(render(5, 'three')); });
  network.onLine = false;
  document.visibilityState = 'visible';
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); tree.update(render(6, 'four')); });
  assert.equal(calls.length, 3);
  network.onLine = true;
  await act(async () => { window.dispatchEvent(new Event('online')); });
  assert.equal(calls.join(), 'one,one,two,four');
  await act(async () => { tree.update(render(7, 'five', false)); });
  await act(async () => { window.dispatchEvent(new Event('online')); tree.unmount(); });
  assert.equal(calls.length, 4);
});
