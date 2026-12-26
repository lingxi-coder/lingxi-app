import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Stage } from '../src/renderer/components/Stage';
import { narrationPreview } from '../src/renderer/components/narrationPreview';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';

(globalThis as { React?: typeof React }).React = React;
function render(text: string, streamed = false) {
  return renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(false) },
    React.createElement(Stage, { sessionKey: 'preview', liveItems: [
      { type: 'narration', id: 'item', role: 'assistant', text, streamed },
    ] })));
}

test('folded rows mount a bounded Markdown preview; live rows use the full source', () => {
  const table = '| A | B |\n|---|---|\n' + '| a | b |\n'.repeat(500) + '| LAST | b |';
  const html = render(table);
  assert.match(html, /<table /);
  assert.ok((html.match(/<tr /g) ?? []).length <= 14);
  assert.doesNotMatch(html, /LAST/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(render(table, true), /LAST/);
  assert.equal(narrationPreview('x' + '🙂'.repeat(4001)), 'x' + '🙂'.repeat(799));
});

test('a folded fence never offers partial code for copying or a partial diagram', () => {
  const source = '```mermaid\nflowchart TB\n' + 'A-->B\n'.repeat(100) + 'LAST\n```';
  assert.doesNotMatch(render(source), /LAST|code-card-copy|<iframe/);
  assert.match(render(source, true), /<iframe/);
  assert.match(render('```ts\nconst a = 1\n```\n' + 'body\n'.repeat(100)), /code-card-copy/);
});
