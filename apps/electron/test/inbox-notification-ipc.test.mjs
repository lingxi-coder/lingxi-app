import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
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

test('the notification database starts before an old window closes and then deletes its data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingxi-notification-storage-'));
  try {
    await mkdir(join(dir, 'profile'));
    await build({
      stdin: {
        contents: `
          import { browserNotificationStorage } from '../../packages/inbox/notification-storage.ts';
          window.storage = browserNotificationStorage;
          window.connections = [];
          const open = indexedDB.open.bind(indexedDB);
          indexedDB.open = (...args) => {
            const request = open(...args);
            request.addEventListener('success', () => window.connections.push(request.result));
            return request;
          };
          window.readNotificationStorage = () => browserNotificationStorage.read('fixture');
          window.patchNotificationStorage = patch => browserNotificationStorage.cache('fixture', patch);
        `,
        resolveDir: root,
      },
      platform: 'browser', bundle: true, outfile: join(dir, 'storage.js'),
    });
    await writeFile(join(dir, 'index.html'), '<!doctype html><script src="storage.js"></script>');
    await writeFile(join(dir, 'main.cjs'), `
      const assert = require('node:assert/strict');
      const { join } = require('node:path');
      const { app, BrowserWindow } = require('electron');
      app.setPath('userData', join(__dirname, 'profile'));
      app.whenReady().then(async () => {
        const oldWindow = new BrowserWindow({ show: false });
        const newWindow = new BrowserWindow({ show: false });
        await Promise.all([oldWindow.loadFile(join(__dirname, 'index.html')), newWindow.loadFile(join(__dirname, 'index.html'))]);
        await oldWindow.webContents.executeJavaScript(\`
          new Promise((resolve, reject) => {
            const open = indexedDB.open('lingxi-notifications', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('accounts');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              window.oldConnection = open.result;
              const transaction = open.result.transaction('accounts', 'readwrite');
              transaction.objectStore('accounts').put({ cache: { count: 20 }, queue: ['obsolete'] }, 'fixture');
              transaction.oncomplete = () => resolve(true);
              transaction.onabort = () => reject(transaction.error);
            };
          })
        \`);
        const fresh = await newWindow.webContents.executeJavaScript(\`
          Promise.race([window.readNotificationStorage(), new Promise(resolve => setTimeout(() => resolve('blocked'), 2000))])
        \`);
        assert.deepEqual(fresh, { cache: undefined, queue: [] });
        await oldWindow.webContents.executeJavaScript('window.oldConnection.close(); true;');
        const databases = await newWindow.webContents.executeJavaScript(\`
          (async () => {
            for (let i = 0; i < 100; i++) {
              const names = (await indexedDB.databases()).map(database => database.name);
              if (!names.includes('lingxi-notifications')) return names;
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw Error('old database still exists');
          })()
        \`);
        assert.deepEqual(databases, ['lingxi-notifications-v2']);
        const cached = await newWindow.webContents.executeJavaScript(\`
          (async () => {
            const metadata = { paged: false, cloudCount: 2, localCount: 0, countAt: 1 };
            const row = (id, seenAt = null) => ({ item: { id, seenAt }, verifiedAt: 1 });
            await window.patchNotificationStorage({ metadata, upsert: [row('one'), row('two')], remove: [] });
            await window.patchNotificationStorage({
              metadata: { ...metadata, cloudCount: 1 }, upsert: [row('one', 2)], remove: []
            });
            return (await window.readNotificationStorage()).cache;
          })()
        \`);
        assert.equal(cached.cloudCount, 1);
        assert.deepEqual(cached.rows.map(({ item }) => [item.id, item.seenAt]), [['one', 2], ['two', null]]);
        const recovery = await newWindow.webContents.executeJavaScript(\`
          (async () => {
            await storage.admit('fixture', [{ id: 'a', action: 'notificationSeen', noticeId: 'one' }]);
            connections[0].close();
            // The close event can arrive after a new transaction is requested.
            const [a, b] = await Promise.all([storage.claim('fixture', 'one'), storage.claim('fixture', 'two')]);
            connections[0].dispatchEvent(new Event('close'));
            await storage.finish('fixture', a.items ? 'one' : 'two', ['a']);
            const reopened = connections.length;
            connections.at(-1).close();
            connections.at(-1).dispatchEvent(new Event('close'));
            const saved = await storage.read('fixture');
            return [reopened, connections.length, (a.items || []).length + (b.items || []).length, saved.queue.length, saved.cache.rows.length];
          })()
        \`);
        assert.deepEqual(recovery, [2, 3, 1, 0, 2]);
        oldWindow.destroy();
        newWindow.destroy();
        app.exit(0);
      }).catch(error => { console.error(error); app.exit(1); });
    `);
    await promisify(execFile)(process.execPath, [join(root, 'node_modules/electron/cli.js'), ...electronTestSwitches, join(dir, 'main.cjs')], {
      timeout: 25_000, cwd: root,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('notification receipts, visible presentation acknowledgments and the Messages badge use real Electron IPC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lingxi-notification-ipc-'));
  try {
    const bundle = (contents, name) => build({
      stdin: { contents, resolveDir: root }, platform: 'node', format: 'cjs', bundle: true,
      external: ['electron', 'firebase/firestore'], outfile: join(dir, name),
    });
    await mkdir(join(dir, 'profile'));
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>Notification IPC</title><script src="queue.js"></script>');
    await Promise.all([
      build({ stdin: { resolveDir: root, contents: `
        import { browserNotificationStorage as storage } from '../../packages/inbox/notification-storage.ts';
        import { NotificationsController } from '../../packages/inbox/notifications.ts';
        window.runStoredPage = async () => {
          const uid = 'owner', id = 'a'.repeat(64);
          await storage.admit(uid, [{ id: 'session/test', action: 'notificationReceiptPage', key: 'team:team01:channel01',
            generation: 1, through: { key: id, lastActivityAt: 100 } }]);
          const saved = await storage.read(uid);
          const model = new NotificationsController(uid, command => window.notificationTestInbox.request(uid, command),
            undefined, storage);
          try {
            await model.start();
            for (let n = 0; n < 150; n++) {
              if (!(await storage.read(uid)).queue.length) return saved.queue[0].uid;
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            throw Error('stored receipt did not drain');
          } finally { model.close(); }
        };
      ` }, platform: 'browser', bundle: true, outfile: join(dir, 'queue.js') }),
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
          let publishMessagesBadge, publishNotifications;
          const paths = [];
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
            watchNotifications: (_sdk, _db, _uid, change) => {
              publishNotifications = change;
              change({ count: 1, shards: { '3': { revision: 4 } } });
              return () => {};
            },
            fetcher: async (_url, init) => {
              const command = JSON.parse(init.body);
              paths.push(command.action);
              if (command.action === 'notificationReceiptPage' &&
                  JSON.stringify(Object.keys(command).sort()) === JSON.stringify(['action','generation','key','through']) &&
                  command.key === item.key && command.through.key === item.id) return Response.json({ ids: [id], next: null });
              if (command.action === 'notices') return Response.json({ items: [item], next: null });
              if (command.action === 'notice' && command.id === id) return Response.json({ item });
              if (command.action === 'notificationSeen' && command.ids.length === 1 && command.ids[0] === id) {
                item.seenAt ??= 200;
                return Response.json({ ok: true, seen: [{ id, seenAt: item.seenAt }] });
              }
              if (command.action === 'notificationCount') return Response.json({ count: Number(item.seenAt === null) });
              return Response.json({ error: 'INVALID_INPUT' }, { status: 400 });
            }
          });
          const win = new BrowserWindow({ show: false, webPreferences: {
            preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
          } });
          const url = pathToFileURL(join(__dirname, 'index.html')).href;
          let foreground = false;
          // Use real navigation, preload and WebContents. Model the window focus
          // locally so this test does not bring a fixture onto the user's desktop.
          const windowTarget = {
            webContents: win.webContents, on: win.on.bind(win), off: win.off.bind(win),
            isDestroyed: () => win.isDestroyed(), isFocused: () => foreground, isVisible: () => foreground,
          };
          const stop = bindInboxIpc(ipcMain, service, () => [windowTarget], url);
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
                window.stopNotifications = window.notificationTestInbox.watchNotifications('owner', value => {
                  window.latestNotifications = value;
                }, () => {});
                const page = await request({ action: 'notices' });
                const id = page.items[0].id;
                const { item } = await request({ action: 'notice', id });
                const before = await request({ action: 'notificationCount' });
                const receipts = [];
                for (let i = 0; i < 2; i++) receipts.push((await request({ action: 'notificationSeen', ids: [id] })).seen);
                const after = await request({ action: 'notificationCount' });
                let rejected = false;
                try { await window.notificationTestInbox.request('different', { action: 'notice', id }); }
                catch (error) { rejected = error.message === 'INVALID_SESSION'; }
                return [item.messageId, before.count, after.count, rejected, window.latestMessagesBadge, receipts];
              })()
            \`);
            assert.deepEqual(outcome, ['message02', 1, 0, true, 4, [[{ id, seenAt: 200 }], [{ id, seenAt: 200 }]]]);
            paths.length = 0;
            assert.equal(await win.webContents.executeJavaScript('window.runStoredPage()'), 'owner');
            assert.equal(paths.filter(path => path === 'notificationReceiptPage').length, 1);
            assert.ok(paths.includes('notificationSeen'));
            assert.ok(!paths.includes('notices'), 'a current server must never scan the legacy timeline for a stored page');
            await waitForFixture(win.webContents, "window.latestNotifications?.count === 1 && window.latestNotifications.shards['3']?.revision === 4");
            publishNotifications({ count: 0, shards: { '3': { revision: 5, changes: [{ id, state: 'seen' }] } } });
            await waitForFixture(win.webContents, "window.latestNotifications?.count === 0 && window.latestNotifications.shards['3']?.changes[0].state === 'seen'");
            publishMessagesBadge(11);
            await waitForFixture(win.webContents, 'window.latestMessagesBadge === 11');
            await win.webContents.executeJavaScript('window.stopBadge(); window.stopNotifications()');
            let shown = 0;
            service.notifyInApp({ title: 'Foreground', body: 'Queued before the renderer was ready' }, {
              key: 'fixture-presentation', expiresAt: Date.now() + 30000,
              eligible: () => true, acknowledge: () => { shown++; },
            });
            const pending = () => win.webContents.executeJavaScript(
              "window.notificationTestInbox.pendingNotificationPresentation('owner')");
            const acknowledge = presentationId => win.webContents.executeJavaScript(
              "window.notificationTestInbox.acknowledgeNotificationPresentation('owner', " + JSON.stringify(presentationId) + ")");
            assert.equal(await pending(), null);
            foreground = true;
            const original = await pending();
            assert.ok(original.presentationId);
            foreground = false;
            assert.equal(await acknowledge(original.presentationId), false);
            assert.equal(shown, 0);
            await win.loadURL(url);
            foreground = true;
            const reloaded = await pending();
            assert.notEqual(reloaded.presentationId, original.presentationId);
            assert.equal(await acknowledge(original.presentationId), false);
            assert.equal(await acknowledge(reloaded.presentationId), true);
            assert.equal(await pending(), null);
            assert.equal(shown, 1);
          } finally {
            stop();
            win.destroy();
          }
          app.exit(0);
        }).catch(error => { console.error(error); app.exit(1); });
      `, 'main.cjs'),
    ]);
    await promisify(execFile)(process.execPath, [join(root, 'node_modules/electron/cli.js'), ...electronTestSwitches, join(dir, 'main.cjs')], {
      timeout: 25_000, cwd: root,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
