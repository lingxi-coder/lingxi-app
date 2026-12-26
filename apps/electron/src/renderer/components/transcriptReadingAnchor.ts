/** Locate the first character crossing the viewport edge. Reuse one Range for
 * all probes, but never mutate the old anchor which may still be in use. */
export function readingTextAnchor(row: Element, viewportTop: number, previous?: Range): Range | undefined {
  const doc = row.ownerDocument;
  const range = doc.createRange();
  function atText(node: Node): Range | undefined {
    const text = node.textContent;
    if (!text?.trim()) return;
    range.selectNodeContents(node);
    const bounds = range.getBoundingClientRect();
    if (!bounds.height || bounds.bottom <= viewportTop || bounds.top > viewportTop) return;
    let low = 0, high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      range.setStart(node, middle);
      range.setEnd(node, middle + 1);
      if (range.getBoundingClientRect().bottom > viewportTop) high = middle;
      else low = middle + 1;
    }
    if (low === text.length) return;
    range.setStart(node, low);
    range.setEnd(node, low + 1);
    return range;
  }

  const last = previous?.startContainer;
  if (last?.nodeType === Node.TEXT_NODE && row.contains(last)) {
    const same = atText(last);
    if (same) return same;
    const walker = doc.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    walker.currentNode = last;
    const forward = range.getBoundingClientRect().bottom <= viewportTop;
    for (let i = 0; i < 6; i++) {
      const next = forward ? walker.nextNode() : walker.previousNode();
      if (!next) break;
      const found = atText(next);
      if (found) return found;
    }
  }

  // Markdown's grid, list items and table rows flow vertically. Only these
  // containers support an ordered search. Cells, inline content, multiple
  // columns and custom renderers still use document order.
  function search(element: Element): Range | undefined {
    const children = element.children;
    if (children.length > 8 && (element.classList.contains('markdown-content')
      || ['UL', 'OL', 'TBODY'].includes(element.tagName))) {
      const style = doc.defaultView?.getComputedStyle(element);
      if (style && (style.columnCount === 'auto' || style.columnCount === '1')
        && style.columnWidth === 'auto' && (style.display === 'block'
          || style.display === 'table-row-group' || (style.display === 'grid' && !style.gridTemplateColumns.includes(' ')))) {
        let low = 0, high = children.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (children[middle]!.getBoundingClientRect().bottom > viewportTop) high = middle;
          else low = middle + 1;
        }
        const block = children[low];
        return block && block.getBoundingClientRect().top <= viewportTop ? search(block) : undefined;
      }
    }
    for (let node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) {
        const found = atText(node);
        if (found) return found;
      } else if (node instanceof Element) {
        const bounds = node.getBoundingClientRect();
        if (bounds.height && (bounds.bottom <= viewportTop || bounds.top > viewportTop)) continue;
        const found = search(node);
        if (found) return found;
      }
    }
    return;
  }
  return search(row);
}
