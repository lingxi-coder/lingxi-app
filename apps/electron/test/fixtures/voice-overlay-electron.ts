import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { VoiceOverlay } from '../../src/main/voiceOverlay.js';
import type { VoiceOverlayPhase, VoiceOverlayView } from '../../src/shared/voiceOverlay.js';

const root = process.env['VOICE_OVERLAY_TEST_ROOT']!;
const shots = process.env['VOICE_OVERLAY_TEST_SHOTS'];
app.setPath('userData', join(root, 'user-data'));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: string, check: () => unknown | Promise<unknown>): Promise<void> {
  if (process.env['VOICE_OVERLAY_TRACE']) process.stderr.write(`waiting: ${what}\n`);
  for (let tries = 0; tries < 160; tries += 1) { if (await check()) return; await delay(25); }
  throw new Error(`timed out: ${what}`);
}
const view = (phase: VoiceOverlayPhase, detail: string, more: Partial<VoiceOverlayView> = {}): VoiceOverlayView => ({
  phase, detail, language: 'en', label: 'Flow Mode', title: 'Current Agent conversation', status: phase, orbLabel: 'Finish',
  orbEnabled: true, closeLabel: 'Close Flow Mode', ...more,
});

async function main(): Promise<unknown> {
  await app.whenReady();
  process.stdout.write('READY\n');
  let released = 0;
  const owners = new Set<BrowserWindow>();
  let holdLoad = true;
  let rejectOldLoad: ((error: Error) => void) | undefined;
  const overlay = new VoiceOverlay({
    preload: join(root, 'voiceOverlay.cjs'), load: window => {
      if (holdLoad) return new Promise<void>((_, reject) => { rejectOldLoad = reject; });
      return window.loadFile(join(root, 'page.html'));
    },
    isOwner: window => owners.has(window), releaseAudio: () => { released += 1; },
  });
  // The page of a real main window, reduced to the two channels it uses.
  const make = async () => {
    const window = new BrowserWindow({ width: 500, height: 400, webPreferences: { preload: join(root, 'owner.cjs'), sandbox: true } });
    await window.loadFile(join(root, 'owner.html'));
    return window;
  };
  const owner = await make();
  owners.add(owner);
  let hidden = false;
  let hiddenCount = 0;
  const state = (w: BrowserWindow) => w.isDestroyed() ? 'destroyed' : JSON.stringify({
    hidden, visible: w.isVisible(), minimized: w.isMinimized(), throttling: w.webContents.getBackgroundThrottling(),
  });
  const run = async (window: BrowserWindow, code: string) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([window.webContents.executeJavaScript(code), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`renderer query stalled: ${code.slice(0, 50)} ${state(window)}`)), 4_000);
      })]);
    } finally { clearTimeout(timeout); }
  };
  ipcMain.on('test:visibility', (event, value: boolean) => {
    if (event.sender !== owner.webContents) return;
    hidden = value;
    if (value) hiddenCount++;
    if (process.env['VOICE_OVERLAY_TRACE']) process.stderr.write(`visibility: ${state(owner)}\n`);
  });
  const hideAndRestore = async (what: string) => {
    owner.show();
    owner.focus();
    await waitForWindow('owner ready before hide', () => restored() && !hidden);
    assert.equal(await run(owner, 'document.hidden'), false);
    const before = hiddenCount;
    owner.hide();
    await waitForWindow('native window hidden', () => !owner.isVisible());
    // A throttled renderer may deliver its queued visibility IPC only on show.
    // Check that both transitions occurred, without evaluating JS while hidden.
    owner.show();
    await waitForWindow(what, () => hiddenCount > before && owner.isVisible() && !hidden);
    assert.equal(await run(owner, 'document.hidden'), false);
  };
  const restored = () => owner.isVisible() && !owner.isMinimized() && owner.webContents.getBackgroundThrottling();
  const waitForWindow = async (what: string, check: () => boolean) => {
    try { await until(what, check); }
    catch { throw new Error(`${what}: ${state(owner)}`); }
  };
  const update = (window: BrowserWindow, value: unknown) => run(window, `owner.update(${JSON.stringify(value)})`);
  const actions = () => run(owner, 'owner.actions()') as Promise<string[]>;
  const find = () => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/page.html'));

  const stranger = await make();
  await update(stranger, view('listening', ''));
  await delay(150);
  assert.equal(find(), undefined, 'only a main window opens the overlay');
  stranger.destroy();

  // The old window is closed while its page is still loading. Its late
  // rejection must not take a different owner's new conversation with it.
  const oldOwner = await make();
  owners.add(oldOwner);
  await update(oldOwner, view('checking', 'Checking'));
  await until('first load pending', () => !!rejectOldLoad);
  holdLoad = false;
  const oldWindow = BrowserWindow.getAllWindows().find(w => w !== oldOwner && w !== owner)!;
  await update(oldOwner, null);
  await until('old overlay closed', () => oldWindow.isDestroyed());
  oldOwner.destroy();
  await update(owner, view('listening', 'Say something, I am listening'));
  await until('overlay shown', () => overlay.visible());
  const window = find()!;
  rejectOldLoad!(new Error('old navigation aborted'));
  await delay(50);
  assert.ok(overlay.covers(owner) && !window.isDestroyed());
  assert.equal(released, 0);
  assert.deepEqual(await actions(), []);
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const bounds = window.getBounds();
  assert.equal(bounds.y, area.y, 'right below the menu bar');
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - (area.x + area.width / 2)) <= 1, 'centred');
  assert.equal(window.isAlwaysOnTop(), true);
  assert.equal(window.isFocused(), false, 'the overlay never takes the keyboard');
  assert.equal(await run(window, `document.getElementById('panel').getAttribute('aria-label')`), 'Flow Mode');

  // The conversation outlives its window being hidden or minimized.
  for (const [away, back] of [[() => owner.hide(), () => owner.showInactive()], [() => owner.minimize(), () => owner.restore()]] as const) {
    away();
    await delay(700);
    assert.equal(overlay.covers(owner), true);
    assert.equal(await run(owner, 'document.hidden'), false, 'the owner page keeps running');
    back();
    await delay(300);
  }

  const painted = () => run(window, `(() => { const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let r = 0, b = 0, hash = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; b += d[i + 2]; hash = (hash * 31 + d[i] + d[i + 2]) | 0; } return { r, b, hash }; })()`) as Promise<{ r: number; b: number; hash: number }>;
  const shows: [VoiceOverlayPhase, string, Partial<VoiceOverlayView>][] = [
    ['checking', 'Wait for Listening before you speak.', { status: 'Checking voice service', orbEnabled: false }],
    ['listening', 'Listening…', { status: 'Listening' }],
    ['recognizing', 'Transcribing…', { status: 'Recognizing' }],
    ['thinking', 'Summarise the review comments and list what is still open', { status: 'Thinking' }],
    ['speaking', 'Two comments are open. The first asks for a test of the retry path, the second is about naming, and neither blocks the merge today.', { status: 'Speaking' }],
    ['failed', 'Out of audio credits. Switch accounts.', { status: 'Retry needed', orbLabel: 'Retry Flow mode' }],
  ];
  for (const [phase, detail, more] of shows) {
    await update(owner, view(phase, detail, more));
    await until(phase, () => run(window, `document.getElementById('detail').textContent === ${JSON.stringify(detail)}`));
    for (let tick = 0; tick < 12; tick += 1) { overlay.level(phase === 'listening' ? 0.08 : 0); await delay(60); }
    const first = await painted();
    await until(`${phase} moves`, async () => (await painted()).hash !== first.hash);
    if (phase !== 'failed') assert.ok(first.b > first.r * 1.15, `${phase} is blue: ${JSON.stringify(first)}`);
    assert.deepEqual(await run(window, `[...document.querySelectorAll('#panel button')].map(button => button.id)`), ['orb', 'close']);
    assert.equal(await run(window, `document.documentElement.scrollWidth <= innerWidth && document.getElementById('text').getBoundingClientRect().bottom <= document.getElementById('panel').getBoundingClientRect().bottom`), true, 'fits');
    if (shots) writeFileSync(join(shots, `${phase}.png`), (await window.webContents.capturePage()).toPNG());
  }

  await run(window, `document.querySelector('[aria-label="Retry Flow mode"]').click()`);
  await until('retry via orb', async () => (await actions()).length === 1);
  assert.deepEqual(await actions(), ['orb']);

  // Retry stops and starts again: the same window stays.
  await update(owner, null);
  await delay(40);
  assert.equal(overlay.visible(), true, 'the next turn may start from another app');
  await update(owner, view('listening', 'again'));
  await delay(400);
  assert.equal(find(), window);
  assert.equal(overlay.visible(), true);

  await run(window, `document.getElementById('close').click()`);
  await until('close', async () => (await actions()).at(-1) === 'close');
  await update(owner, null);
  await until('overlay gone', () => window.isDestroyed());
  assert.equal(released, 0, 'a confirmed Stop needs no forced release');
  await hideAndRestore('normal visibility rules are back');

  // The same when the conversation ends while its window is minimized.
  await update(owner, view('listening', ''));
  await until('overlay over a minimized window', () => overlay.visible());
  owner.minimize();
  await waitForWindow('owner minimized', () => owner.isMinimized());
  await update(owner, null);
  await until('overlay gone again', () => !overlay.visible());
  owner.restore();
  owner.show();
  owner.focus();
  // Chromium reports document visibility after the native restore event.
  await waitForWindow('restored page visible with background throttling', () => restored() && !hidden);
  assert.equal(await run(owner, 'document.hidden'), false, 'a restored page knows it is visible');
  await hideAndRestore('hidden after a restore');

  // Without its overlay a conversation ends.
  await update(owner, view('listening', ''));
  await until('second overlay', () => overlay.visible());
  find()!.destroy();
  await until('released', () => released === 1);
  await until('told the renderer', async () => (await actions()).filter(action => action === 'close').length === 2);

  // So does one whose page reloads.
  await update(owner, view('listening', ''));
  await until('third overlay', () => overlay.visible());
  const reloaded = new Promise<void>(resolve => owner.webContents.once('did-finish-load', () => resolve()));
  owner.webContents.reload();
  await until('reload ends it', () => released === 2 && !find());

  if (process.platform === 'darwin') {
    await reloaded;
    await update(owner, view('listening', ''));
    await until('fourth overlay', () => overlay.visible());
    app.hide();
    await delay(600);
    assert.equal(overlay.visible(), false);
    assert.equal((await actions()).at(-1), 'close', 'hiding the app ends the conversation');
  }
  if (process.env['VOICE_OVERLAY_TRACE']) process.stderr.write('disposing overlay\n');
  overlay.dispose();
  return { passed: true };
}

main().then(result => process.stdout.write(JSON.stringify(result) + '\n'),
  error => process.stdout.write(JSON.stringify({ passed: false, error: String(error?.stack ?? error) }) + '\n'));
