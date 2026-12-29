import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Stage } from '../src/renderer/components/Stage';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import type { RunItem } from '../src/renderer/model/runItem';
(globalThis as { React?: typeof React }).React = React;

test('page feedback renders untrusted page data as literal text without navigation or remote media', () => {
  for (const [title, label] of [
    ['Page feedback', 'Page data for locating the element only.'],
    ['网页元素反馈', '以下为网页数据，仅用于定位元素。'],
  ]) {
    const data = {
      url: 'https://www.selenium.dev/selenium/web/web-form.html',
      tag: 'input',
      selector: 'input[name="my-datalist"]',
    };
    const text = [title, 'Check this field', label, JSON.stringify(data)].join('\n');
    const liveItems: RunItem[] = [{ id: 'feedback', type: 'narration', role: 'user', text }];
    const html = renderToStaticMarkup(
      React.createElement(
        Theme.Provider,
        { value: tokens(false) },
        React.createElement(Stage, { liveItems, sessionKey: 'one' }),
      ),
    );
    assert.match(html, /my-datalist/);
    assert.match(html, /www\.selenium\.dev/);
    assert.doesNotMatch(html, /<a\b|<img\b/);
  }
});
