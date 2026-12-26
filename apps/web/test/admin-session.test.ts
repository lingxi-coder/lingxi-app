import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import ts from 'typescript';

const local = createRequire(import.meta.url);
const { act, create } = local('react-test-renderer');

// Only the auth boundary and HTTP transport are replaced. Exercise the page's actual hooks and handlers.
test('administrators do not inherit the previous login’s JSON, pending requests, preview or draft revision', async context => {
  const source = readFileSync(new URL('../src/pages/AdminModelsPage.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  let change!: (user: { uid: string } | null) => void;
  let pending!: AbortSignal;
  let release!: () => void;
  let revision = 10;
  const writes: any[] = [];
  const mocks: Record<string, unknown> = {
    react: local('react'), 'react/jsx-runtime': local('react/jsx-runtime'),
    'firebase/auth': { onAuthStateChanged(_: unknown, callback: typeof change) { change = callback; return () => {}; } },
    '../admin/firebase': { auth: {} }, '../admin/admin.css': {}, '../assets/google-g.png': {},
    '../admin/catalog': { async catalogRequest(user: { uid: string }, route: string, body: any, method: string, signal: AbortSignal) {
      if (method === 'GET' && route.endsWith('/models')) return { revision, catalog: { models: [], providers: [{ id: 'demo', name: user.uid }] } };
      if (method === 'GET' && route.endsWith('/releases')) return { releases: [] };
      if (route.endsWith('/preview')) {
        if (user.uid === 'Alice') {
          pending = signal;
          await new Promise<void>(resolve => { release = resolve; });
        }
        return body.catalog;
      }
      assert.equal(method, 'PUT');
      writes.push([user.uid, body.expectedRevision, body.catalog.providers[0].name]);
      return { revision: ++revision, catalog: { ...body.catalog, providers: [{ id: 'demo', name: 'normalized' }] } };
    } },
  };
  const loaded: any = {};
  new Function('require', 'exports', outputText)((id: string) => { assert.ok(Object.prototype.hasOwnProperty.call(mocks, id)); return mocks[id]; }, loaded);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  let tree: any;
  context.after(() => {
    act(() => tree?.unmount());
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  await act(async () => { tree = create(createElement(loaded.default, { locale: 'en' })); });
  const button = (label: string) => tree.root.findAllByType('button').find((node: any) => node.children.includes(label));
  const click = (label: string) => act(async () => { assert.ok(!button(label).props.disabled); button(label).props.onClick(); });
  const input = () => tree.root.findByProps({ 'aria-label': 'Catalog JSON' });
  const modify = (name: string) => act(() => {
    const catalog = JSON.parse(input().props.value);
    catalog.providers[0].name = name;
    input().props.onChange({ target: { value: JSON.stringify(catalog) } });
  });
  await act(async () => change({ uid: 'Alice' }));
  await click('Import / export');
  modify('private-draft');
  await click('Apply JSON to draft');
  assert.equal(pending.aborted, false);
  await act(async () => { revision = 11; change(null); change({ uid: 'Bob' }); release(); });
  assert.equal(pending.aborted, true);
  assert.equal(tree.root.findAllByProps({ 'aria-label': 'Catalog JSON' }).length, 0);
  await click('Import / export');
  assert.equal(JSON.parse(input().props.value).providers[0].name, 'Bob');
  modify('Bob-edit');
  await click('Apply JSON to draft');
  await click('Save draft');
  assert.deepEqual(writes, [['Bob', 11, 'Bob-edit']]);
  assert.equal(JSON.parse(input().props.value).providers[0].name, 'normalized');
  modify('same-user-draft');
  await act(async () => { change(null); change({ uid: 'Bob' }); });
  await click('Import / export');
  assert.equal(JSON.parse(input().props.value).providers[0].name, 'Bob');
});
