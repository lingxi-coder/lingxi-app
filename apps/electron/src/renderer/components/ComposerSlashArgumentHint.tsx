import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Paint a hint at the draft's end without adding text to the editable DOM. */
export function ComposerSlashArgumentHint({ editor, text, hint, color }: {
  editor: RefObject<HTMLDivElement>;
  text: string;
  hint: string;
  color: string;
}) {
  const overlay = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const input = editor.current;
    const target = overlay.current;
    const container = target?.parentElement;
    if (!input || !target || !container) return;
    const measure = () => {
      // Range.insertNode can leave empty text siblings after the command, and
      // their collapsed ranges have no geometry. Measure the last text that
      // contributes to the draft instead of the last editable leaf.
      const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      while (walker.nextNode()) {
        if ((walker.currentNode.nodeValue ?? '').replace(/\u200b/g, '')) last = walker.currentNode;
      }
      if (!last) { target.style.visibility = 'hidden'; return; }
      const range = document.createRange();
      range.selectNodeContents(last);
      range.collapse(false);
      const end = range.getBoundingClientRect();
      const bounds = input.getBoundingClientRect();
      const parent = container.getBoundingClientRect();
      const style = getComputedStyle(input);
      // One blank keeps the focus caret in front of the ghost. Starting the
      // hint on the caret paints the prompt over the cursor.
      const blank = caretIsAtEnd(input) ? measureSpace(container, style) : 0;
      const available = input.clientWidth - parseFloat(style.paddingRight) - (end.left - bounds.left) - blank;
      target.style.visibility = end.height > 0 && available > 0
        && end.top >= bounds.top && end.bottom <= bounds.bottom ? 'visible' : 'hidden';
      Object.assign(target.style, {
        left: `${end.left - parent.left + blank}px`, top: `${end.top - parent.top}px`,
        width: `${Math.max(0, available)}px`, height: `${end.height}px`,
        fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
        fontStyle: style.fontStyle, letterSpacing: style.letterSpacing,
        lineHeight: `${end.height}px`,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(input);
    input.addEventListener('scroll', measure, { passive: true });
    document.addEventListener('selectionchange', measure);
    return () => {
      observer.disconnect();
      input.removeEventListener('scroll', measure);
      document.removeEventListener('selectionchange', measure);
    };
  }, [editor, text, hint]);

  return <span ref={overlay} id="composer-slash-argument-hint" className="composer-slash-argument-hint" aria-hidden="true" style={{ color }}>{hint}</span>;
}

function caretIsAtEnd(input: HTMLElement) {
  const selection = document.getSelection();
  const focus = selection?.focusNode;
  if (!selection?.isCollapsed || !focus || !input.contains(focus)) return false;
  try {
    const after = document.createRange();
    after.setStart(focus, selection.focusOffset);
    after.setEnd(input, input.childNodes.length);
    return after.toString().replace(/\u200b/g, '') === '';
  } catch {
    return false;
  }
}

function measureSpace(container: HTMLElement, style: CSSStyleDeclaration) {
  const probe = document.createElement('span');
  probe.textContent = ' ';
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.whiteSpace = 'pre';
  probe.style.font = style.font;
  probe.style.letterSpacing = style.letterSpacing;
  container.appendChild(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width;
}
