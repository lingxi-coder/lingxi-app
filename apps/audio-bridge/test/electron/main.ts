// Included only by test/electron/build.mjs, never by the product entry.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, isAbsolute, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { setDefaultCACertificates } from 'node:tls';
import { app, BrowserWindow, session } from 'electron';
import { openTeamMedia } from '@lingxi/bridge-client';
import { reviewRoomSpeech } from '../../../electron/src/main/teams/roomReview';
import { installTeamsIpc } from '../../../electron/src/main/teams/ipc';
import { connectTestHost } from '../browser/host-fixture.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const home = process.env.ROOM_UI_HOME;
assert.ok(app.isPackaged && home && isAbsolute(home) && home === process.env.HOME);
assert.ok(!process.env.GOOGLE_APPLICATION_CREDENTIALS);
app.setPath('userData', home);
app.setPath('sessionData', home);
app.setPath('logs', home);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
setDefaultCACertificates([readFileSync(join(home, 'test.crt'), 'utf8')]);
const address = process.env.ROOM_ADDRESS!;
assert.match(address, /^wss:\/\/127\.0\.0\.1:\d+\/(bots|voice)$/);
const emit = (type: string) => process.stdout.write('ROOM_EVENT ' + type + '\n');
const noop = () => {};
const subscribe = () => noop;
async function main() {
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_w, _p, done) => done(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) =>
    done({ cancel: !url.startsWith('file:') && !url.startsWith('data:') && !url.startsWith('blob:') }),
  );
  const host = address.endsWith('/bots');
  const win = new BrowserWindow({
    width: 1050,
    height: 820,
    show: false,
    title: 'LingXi · Isolated voice host',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      ...(host ? {} : { preload: join(__dirname, 'out/preload/index.cjs') }),
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('page-title-updated', (e) => e.preventDefault());
  if (!host) {
    installTeamsIpc(
      {
        voiceSeat: async (uid: string, request: { action: string }) => {
          assert.equal(uid, 'Alice');
          if (request.action === 'capabilities') return { rooms: true };
          assert.equal(request.action, 'joinRoom');
          return { ticket: 'A'.repeat(43), url: address };
        },
        voiceSession: () => () => true,
        onChanged: subscribe,
        onMessageSnapshot: subscribe,
        onRosterSnapshot: subscribe,
        onMessagesChanged: subscribe,
        releaseMessageWatches: noop,
        releaseRosterWatches: noop,
        close: noop,
      } as unknown as Parameters<typeof installTeamsIpc>[0],
      () => [win],
    );
    await win.loadFile(join(__dirname, 'room.html'), { search: 'Alice' });
    win.showInactive();
    return;
  }
  await win.loadFile(join(__dirname, 'host.html'));
  win.showInactive();
  const checkSheet = createRequire(import.meta.url)(join(process.resourcesPath, 'room-sheet.node'));
  const receive = connectTestHost({
    emit,
    shutdown: () => app.exit(0),
    connect(url: string) {
      assert.equal(url, address);
      return openTeamMedia(url);
    },
    async review(text: string, signal: AbortSignal, choice: boolean | 'wait') {
      const result = reviewRoomSpeech(win, 'Planner', text, signal);
      const until = Date.now() + 6500;
      let state = 0;
      do {
        await sleep(80);
        state = checkSheet(-1);
        if (state === -1) break;
      } while (state !== 2 && Date.now() < until && !signal.aborted);
      if (state !== 2) throw Error('No matching active native approval with a safe default');
      emit('review');
      assert.equal(await reviewRoomSpeech(win, 'Planner', text, signal), false);
      if (choice !== 'wait') assert.equal(checkSheet(choice ? 1 : 0), 2);
      const approved = await result;
      const closeDeadline = Date.now() + 4000;
      while (checkSheet(-1) !== 0 && Date.now() < closeDeadline) await sleep(60);
      assert.equal(checkSheet(-1), 0);
      assert.equal(approved, choice === true);
      if (choice === 'wait') assert.ok(signal.aborted);
      emit(choice === 'wait' ? 'cancelled' : approved ? 'approved' : 'rejected');
      return approved;
    },
  });
  createInterface({ input: process.stdin })
    .on('line', (line) => receive(JSON.parse(line)))
    .on('close', () => app.exit(0));
  emit('ready');
}
app.on('window-all-closed', () => app.quit());
void main().catch((e) => {
  console.error(e);
  app.exit(1);
});
