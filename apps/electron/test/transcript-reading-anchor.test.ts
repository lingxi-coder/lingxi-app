import test from 'node:test';
import assert from 'node:assert/strict';
import { readingTextAnchor } from '../src/renderer/components/transcriptReadingAnchor';

test('deep jumps, reverse scroll, gaps and stale anchors avoid linear text measurements', () => {
  let probes = 0;
  const document = {
    defaultView: { getComputedStyle: () => ({ display: 'block', columnCount: 'auto', columnWidth: 'auto' }) },
    createRange: () => ({
      startContainer: undefined as TextRow | undefined,
      selectNodeContents(node: TextRow) { this.startContainer = node; },
      setStart() {}, setEnd() {},
      getBoundingClientRect() { probes++; return this.startContainer!.bounds; },
    }),
    createTreeWalker: () => ({
      currentNode: undefined as TextRow | undefined,
      nextNode() { return rows[this.currentNode!.i + 1]?.firstChild; },
      previousNode() { return rows[this.currentNode!.i - 1]?.firstChild; },
    }),
  };
  type TextRow = { nodeType: number; i: number; textContent: string; bounds: { top: number; bottom: number; height: number } };
  const rows = Array.from({ length: 1500 }, (_, i) => {
    const bounds = { top: 20 * i, bottom: 20 * i + 16, height: 16 };
    return { children: [], getBoundingClientRect() { probes++; return bounds; },
      firstChild: { nodeType: 3, i, textContent: 'text', bounds } };
  });
  const list = { children: rows, tagName: 'UL', classList: { contains: () => false }, ownerDocument: document,
    contains: (node: TextRow) => rows[node.i]?.firstChild === node } as unknown as Element;
  const original = globalThis.Node, filter = globalThis.NodeFilter;
  Object.assign(globalThis, { Node: { TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 } });
  try {
    let last: Range | undefined;
    for (const index of [0, 1495, 1496, 1495, 410]) {
      probes = 0;
      last = readingTextAnchor(list, 20 * index + 3, last);
      assert.equal(last?.startContainer, rows[index]!.firstChild);
      assert.ok(probes < 28, 'bounded block and character probes');
    }
    assert.equal(readingTextAnchor(list, 20 * 410 + 19, last), undefined);
    rows[410]!.firstChild = { ...rows[410]!.firstChild };
    assert.equal(readingTextAnchor(list, 20 * 410 + 3, last)?.startContainer, rows[410]!.firstChild);
  } finally { Object.assign(globalThis, { Node: original, NodeFilter: filter }); }
});
