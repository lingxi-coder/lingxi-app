import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Exercise the page's actual submit, Cancel and Escape handlers across renders. As in
// renderer-owner-lifecycle.test.ts, keep hook cells and replace IPC and the DOM.
const code = ts.transpileModule(readFileSync(new URL('../src/renderer/components/settings/pages/CloudProviders.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function page() {
  let cursor = 0, uid = 'first', pulls = 0, cancels = 0;
  const cells: any[] = [];
  const effects: Array<() => void> = [];
  function memo(value: unknown, deps: unknown[], effect = false) {
    const index = cursor++;
    const prior = cells[index];
    if (!prior || deps.some((dep, i) => !Object.is(dep, prior.deps[i]))) {
      const next = cells[index] = { deps, value, cleanup: undefined as undefined | (() => void) };
      if (effect) effects.push(() => { prior?.cleanup?.(); next.cleanup = (value as () => void | (() => void))() || undefined; });
    }
    return cells[index].value;
  }
  const useEffect = (value: unknown, deps: unknown[]) => memo(value, deps, true);
  const hooks = {
    useCallback: memo, useEffect, useLayoutEffect: useEffect,
    useRef(initial: unknown) { const i = cursor++; return cells[i] ??= { current: initial }; },
    useState(initial: unknown) {
      const i = cursor++;
      const slot = cells[i] ??= { state: initial };
      return [slot.state, (value: unknown) => { slot.state = value; }];
    },
  };
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  const imports: Record<string, unknown> = {
    react: hooks, 'react/jsx-runtime': { jsx, jsxs: jsx },
    '../../../bridge/useAccountState': { useAccountState: () => ({ state: { user: { uid, email: 'demo@example.invalid' } } }) },
    '../../../theme/ThemeContext': { useT: () => ({}) }, '../../../i18n/useI18n': { useI18n() {} },
    '../../../i18n/locale': { tr: (key: string) => key },
  };
  const exports: any = {};
  runInNewContext(code, { exports, require: (id: string) => imports[id] ?? {} });
  const api = { async command({ action }: { action: string }) {
    if (action === 'list') return { ok: true, providers: [{ id: 'demo', label: 'Demo' }] };
    assert.equal(action, 'pull');
    pulls++;
    return { ok: false, code: 'REAUTH_REQUIRED' };
  } };
  const requests: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = [];
  const account = { async request({ type }: { type: string }) {
    if (type === 'cancel') { cancels++; return; }
    assert.equal(type, 'signIn');
    const request = Promise.withResolvers<unknown>();
    requests.push(request);
    return request.promise;
  } };
  function nodes(item: any): any[] {
    if (Array.isArray(item)) return item.flatMap(nodes);
    return item?.props ? [item, ...nodes(item.props.children)] : [];
  }
  function render() {
    cursor = 0;
    const tree = exports.CloudProviders({ api, account });
    effects.splice(0).forEach(run => run());
    return nodes(tree);
  }
  const button = (label: string) => render().find(n => n.type === 'button' && [n.props.children].flat().includes(label));
  const event = { preventDefault() {} };
  return {
    async start() {
      render();
      await tick();
      button('provider_vault_pull').props.onClick();
      await tick();
      render().find(n => n.type === 'input').props.onChange({ target: { value: 'fixture' } });
      render().find(n => n.type === 'form').props.onSubmit(event);
      assert.equal(render()[0].props['aria-busy'], true);
      return requests.at(-1)!;
    },
    cancel() { button('provider_accounts_cancel').props.onClick(); },
    escape() { render().find(n => n.props['aria-labelledby'] === 'cloud-reauth-title').props.onCancel(event); },
    switchAccount() { uid = 'second'; render(); },
    unmount() { cells.forEach(cell => cell.cleanup?.()); },
    busy: () => render()[0].props['aria-busy'],
    counts: () => ({ pulls, cancels }),
  };
}

test('closing, switching account or unmounting prevents an import even if password verification succeeds later', async () => {
  for (const action of ['cancel', 'escape', 'switchAccount', 'unmount'] as const) {
    const view = page();
    const request = await view.start();
    view[action]();
    request.resolve({ user: { uid: 'first' } });
    await tick();
    assert.deepEqual(view.counts(), { pulls: 1, cancels: 1 }, action);
  }
});

test('a stale reply cannot clear a newer verification, and only the current successful account pulls', async () => {
  for (const reply of [{ user: { uid: 'first' } }, { user: { uid: 'first' }, error: 'wrong' }, { user: { uid: 'second' } }]) {
    const view = page();
    const stale = await view.start();
    view.cancel();
    const current = await view.start();
    stale.resolve({ user: { uid: 'first' } });
    await tick();
    assert.equal(view.busy(), true);
    assert.deepEqual(view.counts(), { pulls: 2, cancels: 1 });
    current.resolve(reply);
    await tick();
    assert.equal(view.busy(), false);
    assert.equal(view.counts().pulls, reply.user.uid === 'first' && !reply.error ? 3 : 2);
  }
});
