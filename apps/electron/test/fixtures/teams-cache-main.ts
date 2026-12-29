import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { app, BrowserWindow } from 'electron';
import { openTeamsMessageSession, type TeamsMessageSession } from '../../src/main/teams/messageWindow.js';
import { emptyProjection, applyMessageSnapshot, type MessageSnapshot } from '../../../../packages/teams/messages.js';

const profile = process.env.TEAM_CACHE_DESKTOP_PROFILE, resultPath = process.env.TEAM_CACHE_DESKTOP_RESULT;
if (!profile || !resultPath) throw new Error('Isolated cache acceptance paths required');
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
async function main(resultPath: string): Promise<void> {
await app.whenReady();
const base = 'http://127.0.0.1:41791';
let session: TeamsMessageSession | undefined;
const checks: string[] = [];
try {
  const fixture = await fetch(`${base}/fixture?client=desktop`).then(response => response.json());
  assert.equal(fixture.config.projectId, 'demo-lingxi-teams-t0');
  const scope = { teamId: fixture.teamId, generation: fixture.generation };
  const options = { config: fixture.config, uid: fixture.uid, customToken: fixture.customToken, emulator: { host: '127.0.0.1' as const, authPort: 9098, firestorePort: 8085 } };
  const snapshots: MessageSnapshot[] = [];
  let view = emptyProjection(fixture.uid, scope);
  const receive = (value: MessageSnapshot) => { if (value.kind === 'messages') view = applyMessageSnapshot(view, value); snapshots.push(value); };
  function latest(): Extract<MessageSnapshot, { kind: 'messages' }> | undefined { const last = snapshots.filter((value): value is Extract<MessageSnapshot, { kind: 'messages' }> => value.kind === 'messages').at(-1); return last ? { ...last, messages: view.threads[fixture.conversationId]?.messages ?? [] } : undefined; }
  async function until(predicate: () => boolean): Promise<void> { const end = Date.now() + 30000; while (!predicate()) { if (Date.now() >= end) throw new Error('Desktop SDK cache timed out'); await new Promise(resolve => setTimeout(resolve, 20)); } }
  async function history() {
    let rows = [...latest()!.messages];
    while (rows[0]!.seq > 1) {
      const page = await session!.historyPage(scope, fixture.conversationId, rows[0]!.seq);
      assert.ok(page.length && page[0]!.seq < rows[0]!.seq);
      rows = [...page, ...rows];
    }
    assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 125 }, (_, index) => index + 1));
    return rows;
  }
  session = await openTeamsMessageSession({ ...options, customToken: undefined }, undefined, async () => fixture.customToken);
  session.watch('warm', scope, fixture.conversationId, receive);
  await until(() => latest()?.messages.length === 50 && latest()?.fromCache === false);
  assert.equal((await history())[0]!.text, 'Body 1'); checks.push('warm-server-snapshot');
  let window = BrowserWindow.getAllWindows()[0]!;
  const partition = window.webContents.session;
  const pageURL = window.webContents.getURL();
  const databases = () => window.webContents.executeJavaScript("indexedDB.databases().then(rows => rows.map(row => row.name))") as Promise<string[]>;
  assert.ok((await databases()).some(name => name.includes('firestore')));
  checks.push('sdk-database-created');
  assert.equal(partition.listenerCount('will-download'), 1);
  partition.webRequest.onBeforeRequest({ urls: ['http://127.0.0.1:8085/*'] }, (_details, callback) => callback({ cancel: true }));
  await session.close(); snapshots.length = 0;
  assert.equal(partition.listenerCount('will-download'), 0);
  await partition.closeAllConnections();
  session = await openTeamsMessageSession({ ...options, customToken: undefined }, undefined,
    async () => { throw new Error('A restored SDK identity must not wait for /session'); });
  assert.equal(partition.listenerCount('will-download'), 1);
  session.watch('cold', scope, fixture.conversationId, receive);
  await until(() => latest()?.messages.length === 50 && latest()?.fromCache === true); checks.push('disk-cache-offline-reopen');
  assert.equal(latest()!.messages[0]!.text, 'Body 76');
  await fetch(`${base}/edit?client=desktop`);
  partition.webRequest.onBeforeRequest(null);
  await until(() => latest()?.fromCache === false);
  const refreshed = await history();
  assert.equal(refreshed[0]!.text, 'Edited oldest');
  assert.equal(refreshed[1]!.text, ''); assert.equal(refreshed[1]!.recalled, true); checks.push('old-edit-recall-reconnect');
  await fetch(`${base}/read?client=desktop`);
  await until(() => snapshots.some(value => value.kind === 'read' && value.lastReadSeq === 120)); checks.push('cross-device-read');
  await fetch(`${base}/revoke?client=desktop`);
  await until(() => snapshots.some(value => value.kind === 'error' && value.error === 'MEMBERSHIP_REQUIRED')); checks.push('membership-revocation');
  await session.close(true); session = undefined;
  window = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await window.loadURL(pageURL);
    assert.deepEqual(await databases(), []);
    checks.push('logout-removes-sdk-disk-cache');
  } finally { window.destroy(); }
  await assert.rejects(openTeamsMessageSession({ ...options, customToken: undefined })); checks.push('logout-removes-sdk-authentication');
  assert.equal(partition.listenerCount('will-download'), 0); checks.push('session-handlers-released');
  await writeFile(resultPath, JSON.stringify({ pass: true, checks }, null, 2));
} catch (error) {
  await writeFile(resultPath, JSON.stringify({ pass: false, checks, error: error instanceof Error ? error.message : 'FAILED' }, null, 2)); process.exitCode = 1;
} finally { await session?.close(true); app.exit(process.exitCode ? 1 : 0); }

}
void main(resultPath);
