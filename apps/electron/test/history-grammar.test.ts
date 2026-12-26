import { test } from 'node:test';
import assert from 'node:assert/strict';
import core from 'highlight.js/lib/core';
import { loadCodeHighlighter, highlightCodeForDisplay } from '../src/renderer/components/CodeBlock';

test('one explicit diff loads its grammar, and auto detection still loads the full set', async () => {
  const a = loadCodeHighlighter('rs');
  const b = loadCodeHighlighter('rust');
  assert.equal(a, b);
  await a;
  assert.ok(core.getLanguage('rust'));
  assert.equal(core.getLanguage('kotlin'), undefined);
  assert.match(highlightCodeForDisplay('fn main() {}', 'rust', true).html!, /hljs-keyword/);
  await loadCodeHighlighter();
  assert.ok(core.getLanguage('kotlin'));
  assert.ok(highlightCodeForDisplay('def add(x): return x + 1', undefined, true).html);
});
