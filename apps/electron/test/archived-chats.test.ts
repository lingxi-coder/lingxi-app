import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { archivedChatRows, ArchivedChats } from '../src/renderer/components/settings/pages/ArchivedChats';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import { searchNav } from '../src/renderer/components/settings/nav';
(globalThis as { React?: typeof React }).React = React;
const records = Array.from({ length: 35 }, (_, index) => ({ projectPath: index % 2 ? '/project-one' : '/project-two', sessionId: `s${index}`, title: `Chat ${index}`, archivedAt: new Date(2026, 0, index + 1).toISOString() }));

test('archived chats includes all projects and records, newest first without mutating storage', () => {
  const rows = archivedChatRows(records, '');
  assert.equal(rows.length, 35);
  assert.equal(rows[0].sessionId, 's34');
  assert.equal(records[0].sessionId, 's0');
  assert.equal(new Set(rows.map((row) => row.projectPath)).size, 2);
});
test('search matches title, project or session id', () => {
  assert.equal(archivedChatRows(records, ' CHAT 34 ')[0].sessionId, 's34');
  assert.equal(archivedChatRows(records, 'project-one').length, 17);
  assert.equal(archivedChatRows(records, 's34').length, 1);
  assert.deepEqual(archivedChatRows(records, 'absent'), []);
  assert.equal(searchNav('archived')[0].id, 'archived-chats');
});
test('renders full archived list and an honest empty state', () => {
  const render = (archivedSessions: typeof records) => renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(false) }, React.createElement(ArchivedChats, { bridge: { bootstrap: {
    settings: { archivedSessions: archivedSessions.map((row) => ({ ...row, mode: 'chat', projectId: row.projectPath })) },
    conversationSpaces: { activeMode: 'chat', projects: { '/project-one': ['chat'], '/project-two': ['chat'] } },
  } }, onClose() {} } as never)));
  assert.equal((render(records).match(/<li /g) ?? []).length, 35);
  assert.match(render([]), /No archived conversations/);
});

test('large archives show a bounded first page without losing searchable records', () => {
  const archivedSessions = Array.from({ length: 500 }, (_, i) => ({
    projectPath: '/one', projectId: '/one', mode: 'chat', title: 'Archive entry ' + i, sessionId: 's' + i,
    archivedAt: new Date(2026, 0, i + 1).toISOString(),
  }));
  const html = renderToStaticMarkup(React.createElement(Theme.Provider, { value: tokens(false) }, React.createElement(ArchivedChats, {
    bridge: { bootstrap: { settings: { archivedSessions }, conversationSpaces: { activeMode: 'chat', projects: { '/one': ['chat'] } } } },
    onClose() {},
  } as never)));
  assert.equal((html.match(/<li /g) ?? []).length, 50);
  assert.match(html, /Archive entry 499/);
  assert.doesNotMatch(html, /Archive entry 0</);
  assert.match(html, /Next page/);
  assert.equal(archivedChatRows(archivedSessions, 'Archive entry 0')[0]?.sessionId, 's0');
});
