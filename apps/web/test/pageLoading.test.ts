import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { collectImportGraph, runtimeSpecifiers } from './support/importGraph';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(webRoot, 'src/main.tsx');

test('the initial public page graph does not load handbook content or its renderer', () => {
  const graph = collectImportGraph({ entries: [entry], webRoot, followDynamicImports: false });
  const files = [...graph.files].map((file) => path.relative(webRoot, file));
  assert.ok(files.includes('src/app/App.tsx') && files.includes('src/app/router.ts'), 'the graph must reach the app and router');
  assert.ok(files.includes('src/pages/PublicPages.tsx'), 'the public pages must remain in the initial graph');
  assert.deepEqual(files.filter((file) => file.startsWith('src/data/docs/') || /(?:DocsPage|DocsLayout)\.tsx$/u.test(file)), []);

  // Verify the walk can still see the deferred documentation, rather than passing on an incomplete graph.
  const full = collectImportGraph({ entries: [entry], webRoot });
  assert.ok(full.files.has(path.join(webRoot, 'src/pages/DocsPage.tsx')));
  assert.ok(full.files.has(path.join(webRoot, 'src/data/docs/browser.ts')));
  assert.ok(!full.files.has(path.join(webRoot, 'src/data/docs/index.ts')), 'only the build reads the entire handbook');
  const docs = collectImportGraph({ entries: [path.join(webRoot, 'src/pages/DocsPage.tsx')], webRoot, followDynamicImports: false });
  assert.ok(!docs.files.has(path.join(webRoot, 'src/data/docs/search.ts')), 'search loads when its dialog opens');
});

test('documentation styling is loaded with the deferred documentation page', () => {
  const appPath = path.join(webRoot, 'src/app/App.tsx');
  const app = readFileSync(appPath, 'utf8');
  assert.ok(runtimeSpecifiers(appPath, app).includes('../docs.css'));
  assert.ok(!runtimeSpecifiers(appPath, app, false).includes('../docs.css'), 'documentation CSS must not be a static import');
  assert.ok(!runtimeSpecifiers(entry, readFileSync(entry, 'utf8')).includes('./docs.css'));
});

test('public routes defer notifications and authentication until the workspace opens', () => {
  const initial = collectImportGraph({ entries: [entry], webRoot, followDynamicImports: false });
  const files = [...initial.files].map((file) => path.relative(webRoot, file));
  assert.ok(!files.includes('src/inbox/WorkspaceNotifications.tsx'));
  assert.ok(!files.includes('src/app/firebase.ts'));
  assert.ok(!initial.bare.some(({ specifier }) => specifier === 'firebase/auth'));
  assert.ok(collectImportGraph({ entries: [entry], webRoot }).files.has(path.join(webRoot, 'src/inbox/WorkspaceNotifications.tsx')));
  for (const page of ['ChatPage', 'TeamsPage', 'FriendsPage'])
    assert.ok(!files.includes(`src/pages/${page}.tsx`), `${page} should stay lazy`);
  assert.ok(!initial.bare.some(({ specifier }) => specifier === 'firebase/firestore'));
  assert.ok(!files.some((file) => file.endsWith('/packages/inbox/notifications.ts')));
});

test('shared conversation links and Inbox show sign-in before loading the workspace', () => {
  const chat = path.join(webRoot, 'src/pages/ChatPage.tsx');
  const initial = collectImportGraph({ entries: [chat], webRoot, followDynamicImports: false });
  assert.ok(initial.files.has(path.join(webRoot, 'src/teams/SignInCard.tsx')));
  assert.ok(initial.files.has(path.join(webRoot, 'src/chat/OpenInAppBanner.tsx')));
  assert.ok(!initial.bare.some(({ specifier }) => specifier === 'firebase/firestore'));

  const complete = collectImportGraph({ entries: [chat], webRoot });
  for (const deferred of ['src/pages/SignedInChatPage.tsx', 'src/chat/ChatWorkspace.tsx', 'src/chat/agent/AgentPane.tsx', '../../packages/teams/DatasetPage.tsx']) {
    const file = path.resolve(webRoot, deferred);
    assert.ok(!initial.files.has(file), `${deferred} is deferred until sign-in`);
    assert.ok(complete.files.has(file), `${deferred} stays available after sign-in`);
  }
});

test('conversation avatars reuse the artwork without pulling in the remote transcript or desktop catalogs', () => {
  const entries = ['src/teams/TeamsWorkspaceView.tsx', 'src/friends/FriendsWorkspaceView.tsx']
    .map(file => path.join(webRoot, file));
  const graph = collectImportGraph({ entries, webRoot, followDynamicImports: false });
  assert.ok(graph.files.has(path.resolve(webRoot, '../electron/src/renderer/components/agentAvatarArt.ts')));
  assert.ok(!graph.files.has(path.join(webRoot, 'src/remote/reuse.ts')));
  assert.ok(!graph.files.has(path.resolve(webRoot, '../electron/src/renderer/i18n/locale.ts')));
});

test('signed-in chats list history without loading Agent panes or model settings', () => {
  const graph = collectImportGraph({ entries: [path.join(webRoot, 'src/pages/SignedInChatPage.tsx')], webRoot, followDynamicImports: false });
  assert.ok(graph.files.has(path.join(webRoot, 'src/chat/agent/history.ts')));
  for (const name of ['AgentArea', 'AgentPane', 'ProviderSettings', 'WebAudio']) {
    assert.ok(!graph.files.has(path.join(webRoot, 'src/chat/agent', name + '.tsx')), name);
  }
});

test('public pages keep downloads and plans without the console, its chart or its sample records', () => {
  const initial = collectImportGraph({ entries: [entry], webRoot, followDynamicImports: false });
  const full = collectImportGraph({ entries: [entry], webRoot });
  assert.ok(initial.files.has(path.join(webRoot, 'src/data/mockData.ts')));
  for (const deferred of ['pages/ConsolePages.tsx', 'components/charts/LineChart.tsx', 'utils/apiKeys.ts', 'data/consoleData.ts', 'pages/UsagePage.tsx']) {
    const file = path.join(webRoot, 'src', deferred);
    assert.ok(!initial.files.has(file), deferred);
    assert.ok(full.files.has(file), deferred);
  }
});

test('remote pairing and device list defer session-only UI', () => {
  const entries = [path.join(webRoot, 'src/pages/RemotePage.tsx')];
  const initial = collectImportGraph({ entries, webRoot, followDynamicImports: false });
  const full = collectImportGraph({ entries, webRoot });
  assert.ok(initial.files.has(path.join(webRoot, 'src/remote/HostList.tsx')));
  for (const name of ['SessionView', 'Transcript', 'Composer', 'WebSpeechTools']) {
    const file = [...full.files].find(file => file.endsWith('/' + name + '.tsx'));
    assert.ok(file, name);
    assert.ok(!initial.files.has(file), name);
  }
});
