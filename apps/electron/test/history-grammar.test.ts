import { test } from 'node:test';
import assert from 'node:assert/strict';
import core from 'highlight.js/lib/core';
import { loadCodeHighlighter, highlightCodeForDisplay } from '../src/renderer/components/CodeBlock';

test('one explicit diff loads its grammar, and auto detection still loads the full set', async () => {
  await loadCodeHighlighter('unknown-extension');
  assert.equal(core.getLanguage('kotlin'), undefined);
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

test('Scala and Dockerfile register independently and unsupported names stay plain', async () => {
  assert.equal(core.getLanguage('scala'), undefined);
  assert.equal(core.getLanguage('dockerfile'), undefined);
  await loadCodeHighlighter('scala');
  assert.match(highlightCodeForDisplay('object Example {}', 'scala', true).html!, /hljs-keyword/);
  assert.equal(core.getLanguage('dockerfile'), undefined);
  await loadCodeHighlighter('dockerfile');
  assert.match(highlightCodeForDisplay('FROM scratch', 'dockerfile', true).html!, /hljs-keyword/);
  await loadCodeHighlighter('not-a-grammar');
  assert.equal(highlightCodeForDisplay('<x>', 'not-a-grammar', true).html, undefined);
});

test('recycled diff rows share only successful highlighting for the same language', async () => {
  const { diffRowHtml } = await import('../src/renderer/components/DiffView');
  let reads = 0;
  const row = { kind: 'add', line_no: 1, hunk: 0, segments: [{ class: 'plain', get text() {
    reads++; return 'fn main() {}';
  } }] } as const;
  const color = (lang: string) => diffRowHtml(row as any, lang);
  const html = color('rust');
  assert.ok(html);
  assert.equal(color('rust'), html);
  assert.equal(reads, 1);
  color('python');
  assert.equal(reads, 2);
  for (let i = 0; i < 513; i++) diffRowHtml({ ...row } as any, 'rust');
  const prior = reads;
  color('python');
  assert.equal(reads, prior + 1);
});
