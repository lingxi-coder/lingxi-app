import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import * as React from 'react';
import { localAppWorkspaceGroups } from '../src/renderer/bridge/localAppWorkspace';
import { LocalAppsSidebar } from '../src/renderer/components/LocalAppsSidebar';
import { patchSidebarPreferences } from '../src/main/host-utils';
import { Theme } from '../src/renderer/theme/ThemeContext';
import { tokens } from '../src/renderer/theme/tokens';
import type { DesktopLocalApp } from '../src/shared/localApps';

(globalThis as any).React = React;

test('Apps groups only native authoring projects, keeps distinct drafts and exact transcript sources', () => {
  const source = (sessionId: string) => ({ name: 'Notes', projectPath: '/app', sessionId,
    source: { scope: 'repository' as const, transcriptPath: `/saved/${sessionId}.jsonl` } });
  const groups = localAppWorkspaceGroups([], [source('a'), source('b')], {
    '/app': { sessions: [{ uuid: 'a', title: 'First requirement', path: '/wrong/a.jsonl', mode: 'code' },
      { uuid: 'chat-mode', title: 'Unrelated Chat owner', path: '/wrong/chat.jsonl', mode: 'chat' }] },
    '/other/.apps/fake': { sessions: [{ uuid: 'fake', title: 'Not an app', path: '/fake.jsonl', mode: 'code' }] },
  }, [{ projectPath: '/app', sessionId: 'c', mode: 'code' }]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectPath, '/app');
  assert.deepEqual(groups[0].chats.map(chat => chat.sessionId), ['b', 'a', 'c']);
  assert.deepEqual(groups[0].chats[1].selection, source('a').source, 'catalog aliases cannot replace the native verified source');
  assert.equal(groups[0].chats[1].title, 'First requirement');
  const markup = renderToStaticMarkup(createElement(Theme.Provider, { value: tokens(false) }, createElement(LocalAppsSidebar, { groups, activeSessionId: 'a', query: '',
    chatVisible: true, libraryVisible: false, busy: false, error: '', onLibrary() {}, onCreate() {}, onOpen() {}, onEdit() {}, onNewChat() {}, onChat() {}, onRetry() {} })));
  assert.match(markup, /Apps and development chats/);
  assert.match(markup, /aria-current="page"/);
  assert.match(markup, /First requirement/);
  assert.doesNotMatch(markup, /Projects and sessions/);
  assert.doesNotMatch(markup, />Datasets</);
});

test('moving a Global Code chat into an App cwd does not turn it into an App project session', () => {
  const global = { projectPath: '/app', projectId: null, sessionId: 'global', mode: 'code' as const };
  const groups = localAppWorkspaceGroups([], [{ name: 'Project', projectPath: '/app', sessionId: 'native',
    source: { scope: 'current', transcriptPath: '/native.jsonl' } }], {
    '/app': { sessions: [{ uuid: 'global', title: 'Global', path: '/global.jsonl', mode: 'code' }] },
  }, [global], [global]);
  assert.deepEqual(groups[0].chats.map(chat => chat.sessionId), ['native']);
});

test('apps sharing a source project keep their own identity and bound chats', () => {
  const app = (id: string, sessionId: string) => ({ id, name: id, authoring: {
    workspaceId: 'workspace', sourceDirectory: '/app', projectRef: { kind: 'desktopPath', path: '/app' }, authoringSessionId: sessionId,
  } } as DesktopLocalApp);
  const groups = localAppWorkspaceGroups([app('one', 'a'), app('two', 'b')], [], {
    '/app': { sessions: ['a', 'b', 'unbound'].map(uuid => ({ uuid, path: '/' + uuid, title: 'Title ' + uuid, mode: 'code' })) },
  });
  assert.deepEqual(groups.map(group => [group.app?.id, group.chats.map(chat => chat.sessionId)]), [['one', ['a']], ['two', ['b']]]);
  assert.deepEqual(groups.map(group => group.chats[0].title), ['Title a', 'Title b']);
});

test('Code catalogs lazily index the first owner once per snapshot across projects and refreshes', () => {
  let reads = 0;
  const owner = (id: string, projectId: string) => ({ projectPath: projectId, projectId, get sessionId() { reads++; return id; } });
  const owners = [owner('owned', '/b'), owner('owned', '/a'), owner('elsewhere', '/other')];
  const sources = ['/a', '/b'].map(projectPath => ({ projectPath, name: projectPath, sessionId: projectPath,
    source: { scope: 'current' as const, transcriptPath: projectPath + '/native' } }));
  const row = (uuid: string, mode = 'code') => ({ uuid, mode, title: 'Title ' + uuid, path: '/' + uuid });
  localAppWorkspaceGroups([], sources, {}, [], owners);
  localAppWorkspaceGroups([], sources, { '/a': { sessions: [row('chat', 'chat')] } }, [], owners);
  assert.equal(reads, 0);
  const catalogs = { '/a': { sessions: [row('owned'), row('elsewhere'), row('unknown')] }, '/b': { sessions: [row('owned')] } };
  for (let pass = 0; pass < 2; pass++) {
    const groups = localAppWorkspaceGroups([], sources, { ...catalogs }, [], owners);
    assert.deepEqual(groups.map(group => group.chats.map(chat => chat.sessionId)), [['/b', 'owned'], ['/a', 'unknown']]);
    assert.deepEqual(groups[1].chats[1].selection, { scope: 'current', transcriptPath: '/unknown' });
  }
  assert.equal(reads, owners.length);
  const refreshed = localAppWorkspaceGroups([], sources, catalogs, [], [owner('owned', '/a')]);
  assert.deepEqual(refreshed[0].chats.map(chat => chat.sessionId), ['/b']);
  assert.equal(refreshed[1].chats[1].title, 'Title owned');
});

test('native source ownership joins an installed App to its project even in Chat mode', () => {
  const groups = localAppWorkspaceGroups([{ id: 'one', name: 'Notes' } as DesktopLocalApp], [
    { appId: 'one', name: 'Project', projectPath: '/app', sessionId: 'a', source: { scope: 'current', transcriptPath: '/a.jsonl' } },
    { appId: 'one', name: 'Project', projectPath: '/app', sessionId: 'b', source: { scope: 'current', transcriptPath: '/b.jsonl' } },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectPath, '/app');
  assert.equal(groups[0].chats.length, 2);
});


test('Apps sidebar mode survives validated settings updates', () => {
  const first = patchSidebarPreferences(undefined, { mode: 'apps' }, []);
  assert.equal(first.mode, 'apps');
  assert.equal(patchSidebarPreferences(first, { chatSort: 'created' }, []).mode, 'apps');
});

test('authoring project grouping indexes paths and sessions even with long app histories', () => {
  const size = 800;
  for (const kind of ['distinct', 'installed', 'shared']) {
    let reads = 0;
    const sources = Array.from({ length: size }, (_, i) => ({
      get projectPath() { reads++; return kind === 'shared' ? '/one' : '/p' + i; },
      get sessionId() { reads++; return 's' + i; },
      name: 'App ' + i,
      appId: kind === 'installed' ? 'app' + i : undefined,
      source: { scope: 'current' as const, transcriptPath: '/mock/' + i },
    }));
    const apps = kind === 'installed' ? sources.map((row, i) => ({ id: 'app' + i, name: row.name } as DesktopLocalApp)) : [];
    const groups = localAppWorkspaceGroups(apps, sources);
    assert.equal(groups.length, kind === 'shared' ? 1 : size);
    assert.equal(groups.flatMap(group => group.chats).length, size);
    assert.ok(reads < size * 8, kind + ' ' + reads);
  }
});

test('shared app paths prefer explicit bindings, then first group order, and never infer ambiguous draft owners', () => {
  const apps = ['first', 'second'].map(id => ({ id, name: id } as DesktopLocalApp));
  const source = (sessionId: string, transcriptPath: string, appId?: string) => ({
    sessionId, appId, name: 'Project', projectPath: '/shared', source: { scope: 'repository' as const, transcriptPath },
  });
  const groups = localAppWorkspaceGroups(apps, [
    source('same', '/newest'), source('other', '/fallback'), source('same', '/one', 'first'), source('same', '/two', 'second'),
  ], { '/shared': { sessions: [{ uuid: 'same', title: 'Updated', mode: 'code', path: '/ignore' }] } },
  [{ sessionId: 'draft', mode: 'code', projectPath: '/shared' }]);
  assert.deepEqual(groups.map(group => [group.key, group.chats[0].selection?.transcriptPath, group.chats[0].title]),
    [['first', '/newest', 'Updated'], ['second', '/two', 'Updated'], ['/shared', '/fallback', 'Project']]);
  assert.deepEqual(groups.map(group => group.chats.length), [1, 1, 1]);
});
