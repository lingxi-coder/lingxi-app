import { electronTestSwitches } from './fixtures/electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import electronBinary from 'electron';
import { createServer } from 'vite';

// TEAMS_E2E_SCREENSHOTS=<directory> also leaves screenshots of the window there (light and dark, Teams and Bots).
test('the Teams mode of the sidebar works in the whole window: rail count, conversations, stream, sending, settings window, View menu, invitation link, saved mode', async () => {
  const result = await runFixture();
  for (const name of ['railBadge', 'teamsMode', 'search', 'stream', 'sends', 'settingsPopup', 'settingsMenu', 'appsWorkspace', 'pageForward', 'badgeFollowsReading', 'focus', 'invite', 'dialogs', 'restored', 'signedOut', 'cappedBadge', 'botAvatar']) assert.equal(result[name], true, name);
});

test('Teams loading keeps a single status and a stable sidebar while conversations arrive', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAM_LOADING: '1' })).teamLoading, true);
});

test('Teams reserves the same space for the team mark and pictures throughout loading and re-entry', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAM_PICTURES: '1' })).pictures, true);
});

test('Teams chat bubbles, dataset action and settings window work together', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAMS_CHAT_CHROME: '1' })).chatChrome, true);
});

test('Bot chat keeps only the details toggle and moves tools, examples and permissions to the panel in both themes', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_BOT_PANEL: '1' })).botPanel, true);
});

test('Bot chat starts native dictation on first use and refreshes a denied grant on return', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_BOT_DICTATION: '1' })).dictation, true);
});

test('Team Bot rows open details and composer focus keeps the editor background', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAM_BOT_UI: '1' })).teamBotUi, true);
});

test('Team settings opens from the team menu, keeps the chat draft and adapts to the window', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAM_SETTINGS: '1' })).teamSettings, true);
});

test('DM settings and Add Friend open over the chat and return focus to their triggers', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_FRIEND_SETTINGS: '1' })).friendSettings, true);
});

test('Team and Channel invitations from Unified Inbox Home open the latest confirmation without joining', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAM_INVITE_INBOX: '1' })).unifiedInboxTeamInvite, true);
});

test('Desktop opens Friend links from Private chats, excludes Team rows, and links to older rooms in the current Team', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_COLLABORATION_ROUTING: '1' })).collaborationRouting, true);
});

test('the Desktop content topbar leaves space to drag between clickable controls', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TOPBAR_DRAG: '1' })).topbarDrag, true);
});

async function runFixture(fixtureEnv = {}) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const fixtureRoot = join(root, 'test/fixtures');
  const cacheDir = mkdtempSync(join(tmpdir(), 'lingxi-teams-sidebar-vite-'));
  const userData = mkdtempSync(join(tmpdir(), 'lingxi-teams-sidebar-electron-'));
  const vite = await createServer({ root: fixtureRoot, cacheDir, configFile: false, logLevel: 'error',
    define: { __LINGXI_INTERNAL_BUILD__: 'true' },
    server: { host: '127.0.0.1', port: 0, hmr: false, fs: { allow: [resolve(root, '../..')] } }, plugins: [react()],
    optimizeDeps: { entries: ['teams-sidebar-fixture.html'] },
    resolve: { alias: { '@renderer': resolve(root, 'src/renderer') }, dedupe: ['react', 'react-dom', 'qrcode-generator'] } });
  let child;
  try {
    await vite.listen();
    const address = vite.httpServer.address();
    child = spawn(electronBinary, [...electronTestSwitches, join(fixtureRoot, 'teams-sidebar-electron.mjs'), `http://127.0.0.1:${address.port}/teams-sidebar-fixture.html`], {
      cwd: root, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_IS_DEV: '0', LINGXI_TEST_USER_DATA: userData, ...fixtureEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = ''; let errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    await new Promise((resolveResult, reject) => {
      const timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`Teams sidebar timed out\n${errors}`)); }, 120_000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', code => { clearTimeout(timeout); code === 0 ? resolveResult() : reject(new Error(`Teams sidebar exited ${code}\n${errors}`)); });
    });
    return JSON.parse(output.trim().split('\n').at(-1));
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    await vite.close();
    rmSync(cacheDir, { recursive: true, force: true });
    rmSync(userData, { recursive: true, force: true });
  }
}

test('Desktop Teams restores the last conversation and ignores stale memberships', async () => {
  assert.equal((await runFixture({ LINGXI_TEST_TEAMS_RESTORE: '1' })).teamsRestore, true);
});
