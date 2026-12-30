import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupSessionsByProject, reorderedSessionIds, sortSidebarSessions, type SidebarSession } from '../src/renderer/bridge/conversationCatalog';

test('workspace relocation preserves Global and project membership in both spaces', () => {
  const row = (uuid: string, mode: 'chat' | 'code') => ({ uuid, mode, title: uuid, path: `/transcripts/${uuid}`,
    modified_rfc3339: '', message_count: 1 });
  const globalChat = row('global-chat', 'chat'), projectChat = row('project-chat', 'chat');
  const globalCode = row('global-code', 'code'), undiscovered = row('unregistered', 'chat');
  const unknownGlobal = row('unregistered-global', 'chat');
  const catalogs = {
    '/global': { sessions: [globalChat, unknownGlobal] }, // stale alias and unknown owner must not be projected
    '/project': { sessions: [globalChat, globalCode, undiscovered] },
    '/elsewhere': { sessions: [projectChat] },
  };
  const owners = [
    { sessionId: 'global-chat', mode: 'chat' as const, projectId: null, projectPath: '/project' },
    { sessionId: 'global-code', mode: 'code' as const, projectId: null, projectPath: '/project' },
    { sessionId: 'project-chat', mode: 'chat' as const, projectId: '/project', projectPath: '/elsewhere' },
  ];
  assert.deepEqual(groupSessionsByProject(catalogs, owners, 'chat').get(null)!.map(({ projectPath, session }) => [projectPath, session.uuid]),
    [['/project', 'global-chat']]);
  assert.deepEqual(groupSessionsByProject(catalogs, owners, 'code').get(null)!.map(({ projectPath, session }) => [projectPath, session.uuid]),
    [['/project', 'global-code']]);
  assert.deepEqual(groupSessionsByProject(catalogs, owners, 'chat').get('/project')!.map(({ projectPath, session }) => [projectPath, session.uuid]),
    [['/elsewhere', 'project-chat']]);
});

test('a drag through filtered or collapsed rows only rearranges visible slots', () => {
  const rows: SidebarSession[] = ['a', 'b', 'c', 'd', 'e'].map(uuid => ({
    projectPath: '/workspace/' + uuid,
    session: { uuid, title: uuid, path: '/transcript/' + uuid, mode: 'chat', modified_rfc3339: '', message_count: 1 },
  }));
  const visible = [rows[0]!, rows[2]!, rows[4]!];
  const order = reorderedSessionIds(rows, visible, 0, 2);
  assert.deepEqual(order, ['c', 'b', 'e', 'd', 'a']);
  assert.deepEqual(sortSidebarSessions(rows, order).map(row => row.session.uuid), order);
  assert.deepEqual(reorderedSessionIds(rows, visible, 2, 1), ['a', 'b', 'e', 'd', 'c']);
  assert.equal(reorderedSessionIds(rows, visible, 2, 2), undefined);
  assert.equal(reorderedSessionIds(rows, visible, 0, 3), undefined);
});
