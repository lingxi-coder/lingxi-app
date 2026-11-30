import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

test('notification receipts and the independent Messages badge use real Electron IPC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingxi-notification-ipc-'));
  try {
    const bundle = (contents, name) => build({
      stdin: { contents, resolveDir: root }, platform: 'node', format: 'cjs', bundle: true,
      external: ['electron', 'firebase/firestore'], outfile: join(dir, name),
    });
    await mkdir(join(dir, 'profile'));
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>Notification IPC</title>');
    await Promise.all([
      bundle(`
        import { contextBridge } from 'electron';
        import { inboxApi } from './src/preload/inbox.ts';
        contextBridge.exposeInMainWorld('notificationTestInbox', inboxApi);
      `, 'preload.cjs'),
      bundle(`
        import assert from 'node:assert/strict';
        import { join } from 'node:path';
        import { pathToFileURL } from 'node:url';
        import { app, BrowserWindow, ipcMain } from 'electron';
        import { bindInboxIpc } from './src/main/inbox/bindIpc.ts';
        import { InboxService } from './src/main/inbox/service.ts';
        import { waitForFixture } from './test/fixtures/electron-test-environment.mjs';
        const userData = join(__dirname, 'profile');
        app.setPath('userData', userData);
        app.whenReady().then(async () => {
          const id = 'a'.repeat(64);
          const item = { id, key: 'team:team01:channel01', generation: 1, through: 2, kind: 'mention',
            title: 'Channel', sourceLabel: 'Team', messageId: 'message02', lastActivityAt: 100, seenAt: null };
          let publishMessagesBadge;
          const service = new InboxService({
            userData, localSessions: async () => [],
            account: { snapshot: () => ({ user: { uid: 'owner' } }), getIdToken: async () => 'test', onChanged: () => () => {} },
            teams: { firestore: async () => ({ db: {} }) },
            sourceCredentials: { persistent: false },
            watch: (_sdk, _db, _uid, _dirty, _badge, _error, messageBadge) => {
              publishMessagesBadge = messageBadge;
              messageBadge(4);
              return () => {};
            },
            fetcher: async (_url, init) => {
              const command = JSON.parse(init.body);
              if (command.action === 'notices') return Response.json({ items: [item], next: null });
              if (command.action === 'notice' && command.id === id) return Response.json({ item });
              if (command.action === 'notificationSeen' && command.ids.length === 1 && command.ids[0] === id) {
                item.seenAt ??= 200;
                return Response.json({ ok: true });
              }
              if (command.action === 'notificationCount') return Response.json({ count: Number(item.seenAt === null) });
              return Response.json({ error: 'INVALID_INPUT' }, { status: 400 });
            }
          });
          const win = new BrowserWindow({ show: false, webPreferences: {
            preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
          } });
          const url = pathToFileURL(join(__dirname, 'index.html')).href;
          const stop = bindInboxIpc(ipcMain, service, () => [win], url);
          try {
            await win.loadURL(url);
            const outcome = await win.webContents.executeJavaScript(\`
              (async () => {
                const request = command => window.notificationTestInbox.request('owner', command);
                await new Promise((resolve, reject) => {
                  window.stopBadge = window.notificationTestInbox.watch('owner', () => {}, () => {}, reject, count => {
                    window.latestMessagesBadge = count;
                    if (count !== undefined) resolve(count);
                  });
                });
                const page = await request({ action: 'notices' });
                const id = page.items[0].id;
                const { item } = await request({ action: 'notice', id });
                const before = await request({ action: 'notificationCount' });
                await request({ action: 'notificationSeen', ids: [id] });
                await request({ action: 'notificationSeen', ids: [id] });
                const after = await request({ action: 'notificationCount' });
                let rejected = false;
                try { await window.notificationTestInbox.request('different', { action: 'notice', id }); }
                catch (error) { rejected = error.message === 'INVALID_SESSION'; }
                return [item.messageId, before.count, after.count, rejected, window.latestMessagesBadge];
              })()
            \`);
            assert.deepEqual(outcome, ['message02', 1, 0, true, 4]);
            publishMessagesBadge(11);
            await waitForFixture(win.webContents, 'window.latestMessagesBadge === 11');
            await win.webContents.executeJavaScript('window.stopBadge()');
          } finally {
            stop();
            win.destroy();
          }
          app.exit(0);
        }).catch(error => { console.error(error); app.exit(1); });
      `, 'main.cjs'),
    ]);
    await promisify(execFile)(process.execPath, [join(root, 'node_modules/electron/cli.js'), join(dir, 'main.cjs')], {
      timeout: 25_000, cwd: root,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
