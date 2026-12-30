import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement, useSyncExternalStore, type ReactElement } from 'react';

// The locked renderer is required so interaction coverage cannot silently skip.
const require = createRequire(import.meta.url);
const renderer: { create(element: ReactElement, options?: unknown): any; act(work: () => Promise<void> | void): Promise<void> } = require('react-test-renderer');
const domCleanup = new WeakMap<TestContext, (() => void)[]>();
export const scenario = (name: string, run: (context: TestContext) => Promise<void>) => test(name, async context => {
  const cleanup: (() => void)[] = [];
  domCleanup.set(context, cleanup);
  try { await run(context); }
  finally {
    // Node runs after hooks in registration order. Unmount all React trees before restoring their document.
    context.after(() => { for (const restore of cleanup.reverse()) restore(); });
  }
});
export const reactTestRenderer = () => renderer;

// ── A just-enough browser: refs, the document, and HTMLElement ──

export function hostNode() {
  const node: Record<string, unknown> = {
    ownerDocument: globalThis.document, open: false, style: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetTop: 0, value: '', selectionStart: 0, selectionEnd: 0,
    focus() {}, blur() {}, select() {}, setSelectionRange() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [], closest: () => null, contains: () => false,
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    showModal() { node.open = true; }, close() { node.open = false; },
  };
  return node;
}
export function editorNode() {
  type TextNode = { nodeType: number; nodeValue: string };
  const createTextNode = (nodeValue: string): TextNode => ({ nodeType: 3, nodeValue });
  let start = 0, end = 0;
  const node = Object.assign(new EventTarget(), hostNode(), {
    addEventListener: EventTarget.prototype.addEventListener,
    removeEventListener: EventTarget.prototype.removeEventListener,
    nodeType: 1, childNodes: [] as TextNode[],
    textContent: '',
    contains(child: unknown) { return child === node || node.childNodes.some(text => text === child); },
    replaceChildren(content: { children: TextNode[] }) { node.childNodes = content.children; },
    selectText(value: string, from = value.length, to = from) {
      node.childNodes = [createTextNode(value)]; start = from; end = to;
    },
    ownerDocument: {
      activeElement: null as unknown, addEventListener() {}, removeEventListener() {},
      createTextNode,
      createDocumentFragment() {
        const children: TextNode[] = [];
        return { children, append(child: TextNode) { children.push(child); } };
      },
      createRange() {
        let offset = 0;
        return {
          selectNodeContents() { offset = node.textContent.length; },
          setStart(_node: unknown, value: number) { offset = value; },
          collapse() {},
          get offset() { return offset; },
        };
      },
      createTreeWalker() {
        let index = 0;
        return { nextNode: () => node.childNodes[index++] ?? null };
      },
      getSelection() {
        const boundary = node.childNodes[0] ?? node;
        return {
          rangeCount: 1,
          getRangeAt: () => ({ commonAncestorContainer: boundary, startContainer: boundary, endContainer: boundary, startOffset: start, endOffset: end }),
          removeAllRanges() {},
          addRange(range: { offset: number }) { start = end = range.offset; },
        };
      },
    },
  });
  // Object.assign reads accessors, so install the live text accessor on the host.
  Object.defineProperty(node, 'textContent', { get: () => node.childNodes.map(child => child.nodeValue).join('') });
  return node;
}

export function withDraftStorage(context: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  return storage;
}

export function withDom(context: TestContext): void {
  const names = ['document', 'window', 'HTMLElement', 'ResizeObserver', 'getComputedStyle'] as const;
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  class FakeElement {}
  class TestResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: TestResizeObserver });
  Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: () => ({ fontSize: '16px' }) });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeElement });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    activeElement: null, addEventListener() {}, removeEventListener() {}, contains: () => true,
    getElementById: () => null, querySelector: () => null,
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 0; } } });
  const restore = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  const cleanup = domCleanup.get(context);
  if (cleanup) cleanup.push(restore);
  else context.after(restore);
}

// ── Rendering and driving ──

export const settle = async (turns = 10) => { for (let i = 0; i < turns; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
/** What a view needs of a workspace: the Teams workspace and the Friends workspace both are one. */
export interface Store<Snapshot> { subscribe(listener: () => void): () => void; getSnapshot(): Snapshot }
export function Host<Snapshot>({ workspace, render }: { workspace: Store<Snapshot>; render(snapshot: Snapshot): ReactElement }): ReactElement {
  return render(useSyncExternalStore(workspace.subscribe, workspace.getSnapshot));
}
export const classes = (node: any) => String(node.props.className ?? '').split(' ');
export const textOf = (node: any): string => typeof node === 'string' ? node : (node.children ?? []).map(textOf).join('');

export async function mount<Snapshot>(workspace: Store<Snapshot>, render: (snapshot: Snapshot) => ReactElement,
  createNodeMock: (element: ReactElement) => unknown = element => element.props.contentEditable ? editorNode() : hostNode()) {
  const { create, act } = renderer!;
  let tree: any;
  let editor: ReturnType<typeof editorNode> | undefined;
  await act(async () => {
    tree = create(createElement(Host, { workspace, render }), { createNodeMock: (element: ReactElement) =>
      element.props.contentEditable ? (editor = createNodeMock(element) as typeof editor) : createNodeMock(element) });
    await settle();
  });
  const find = (match: (node: any) => boolean): any[] => tree.root.findAll((node: any) => typeof node.type === 'string' && match(node));
  const one = (match: (node: any) => boolean, label: string): any => {
    const found = find(match);
    if (found.length !== 1) throw new Error(`expected one ${label}, found ${found.length}`);
    return found[0];
  };
  const page = {
    find,
    messageEditor: () => find(node => node.props.contentEditable === true)[0],
    editorText: () => editor?.textContent,
    byClass: (name: string) => find(node => classes(node).includes(name)),
    oneByClass: (name: string) => one(node => classes(node).includes(name), `.${name}`),
    byLabel: (label: string) => find(node => node.props['aria-label'] === label),
    oneByLabel: (label: string) => one(node => node.props['aria-label'] === label, `[aria-label="${label}"]`),
    button: (text: string) => one(node => node.type === 'button' && textOf(node) === text, `button "${text}"`),
    has: (text: string) => find(node => node.type === 'button' && textOf(node) === text).length > 0,
    text: () => textOf(tree.toJSON() === null ? '' : { children: [].concat(tree.toJSON()).map(function walk(n: any): any { return typeof n === 'string' ? n : { children: (n.children ?? []).map(walk) }; }) }),
    async during(work: () => void | Promise<void>) { await act(async () => { await work(); await settle(); }); await act(async () => { await settle(); }); },
    async click(node: any) { assert.notEqual(node.props.disabled, true, 'a disabled control cannot be pressed'); await page.during(() => node.props.onClick({ preventDefault() {}, stopPropagation() {} })); },
    async check(node: any, checked = true) { await page.during(() => node.props.onChange({ target: { checked } })); },
    async submit(form: any = one(node => node.type === 'form', 'form')) { await page.during(() => form.props.onSubmit({ preventDefault() {} })); },
    async type(node: any, value: string, caret = value.length) {
      await page.during(() => {
        if (node.props.contentEditable) {
          editor!.selectText(value, caret);
          node.props.onInput({ nativeEvent: { inputType: 'insertText' } });
        } else {
          node.props.onChange({ target: { value, selectionStart: caret }, currentTarget: { value, selectionStart: caret } });
        }
      });
    },
    async key(node: any, key: string, more: Record<string, unknown> = {}) {
      let prevented = false;
      await page.during(() => node.props.onKeyDown({ key, shiftKey: false, keyCode: key === 'Enter' ? 13 : 0, nativeEvent: { isComposing: false }, preventDefault() { prevented = true; }, stopPropagation() {}, defaultPrevented: false, target: node, currentTarget: node, ...more }));
      return prevented;
    },
    async unmount() { await act(async () => tree.unmount()); },
  };
  return page;
}
