import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, screen } from 'electron';
import { runSettingsFixture as runFixture } from './settings-screen-process.mjs';
import { VoiceOverlay } from '../../src/main/voiceOverlay.js';
import type { VoiceOverlayPhase, VoiceOverlayView } from '../../src/shared/voiceOverlay.js';

const root = process.env['VOICE_OVERLAY_TEST_ROOT']!;
const shots = process.env['VOICE_OVERLAY_TEST_SHOTS'];
// On locked Windows CI desktops, Chromium can mark every window occluded.
// Native hide/minimize and renderer throttling are still exercised below.
if (process.platform === 'win32' && process.env['CI'] === 'true') {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}
app.setPath('userData', join(root, 'user-data'));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: string, check: () => unknown | Promise<unknown>): Promise<void> {
  for (let tries = 0; tries < 160; tries += 1) { if (await check()) return; await delay(25); }
  throw new Error(`timed out: ${what}`);
}
const view = (phase: VoiceOverlayPhase, detail: string, more: Partial<VoiceOverlayView> = {}): VoiceOverlayView => ({
  phase, detail, language: 'en', label: 'Flow Mode', title: 'Current Agent conversation', status: phase, orbLabel: 'Finish',
  orbEnabled: true, retryVisible: false, retryLabel: 'Retry', closeLabel: 'Close Flow Mode', ...more,
});

async function main(): Promise<unknown> {
  await app.whenReady();
  let released = 0;
  const owners = new Set<BrowserWindow>();
  const overlay = new VoiceOverlay({
    preload: join(root, 'voiceOverlay.cjs'), load: window => {
      // A headless display can occlude the panel. The owner keeps its normal
      // visibility rules, which are part of the lifecycle assertions below.
      window.webContents.setBackgroundThrottling(false);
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
  // A hidden renderer may suspend script evaluation. Observe its actual
  // visibility events from the main process before hiding or showing it.
  let hiddenEvents = 0;
  owner.webContents.on('ipc-message', (_event, channel, state) => {
    if (channel === 'fixture:visibility' && state === true) hiddenEvents++;
  });
  const run = (window: BrowserWindow, code: string) => window.webContents.executeJavaScript(code);
  const update = (window: BrowserWindow, value: unknown) => run(window, `owner.update(${JSON.stringify(value)})`);
  const showOwner = async (phase: string) => {
    // A newly uncovered window can still be hidden to Chromium. Confirm the
    // visible state before changing how the overlay schedules its owner.
    if (owner.isMinimized()) owner.restore();
    owner.show();
    owner.moveTop();
    await until(`${phase} visible owner`, async () => owner.isVisible() && !owner.isMinimized()
      && await run(owner, '!document.hidden'));
  };
  const checkVisibilityCycle = async (phase: string) => {
    await showOwner(phase);
    const before = hiddenEvents;
    owner.hide();
    await until(`${phase} hidden`, () => !owner.isVisible() && hiddenEvents > before);
    await showOwner(`${phase} re-show`);
  };
  const actions = () => run(owner, 'owner.actions()') as Promise<string[]>;
  const find = () => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/page.html'));

  const stranger = await make();
  await update(stranger, view('listening', ''));
  await delay(150);
  assert.equal(find(), undefined, 'only a main window opens the overlay');
  stranger.destroy();
  await showOwner('initial');

  await update(owner, view('listening', 'Say something, I am listening'));
  await until('overlay shown', () => overlay.visible());
  const window = find()!;
  // The runner may request reduced motion. Exercise both preferences explicitly.
  const debug = window.webContents.debugger;
  debug.attach('1.3');
  const setMotion = async (value: 'no-preference' | 'reduce') => {
    await debug.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    await until(value, () => run(window, `matchMedia('(prefers-reduced-motion: ${value})').matches`));
  };
  await setMotion('no-preference');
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
    assert.equal(owner.webContents.getBackgroundThrottling(), false, 'the overlay keeps its owner scheduled');
    assert.equal(await run(owner, 'document.hidden'), false, 'the owner page keeps running');
    back();
    await until('owner restored', () => owner.isVisible() && !owner.isMinimized());
  }

  const painted = () => run(window, `(() => { const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let r = 0, b = 0, hash = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; b += d[i + 2]; hash = (hash * 31 + d[i] + d[i + 2]) | 0; } return { r, b, hash }; })()`) as Promise<{ r: number; b: number; hash: number }>;
  const shows: [VoiceOverlayPhase, string, Partial<VoiceOverlayView>][] = [
    ['listening', 'Say something, I am listening', { status: 'Listening' }],
    ['thinking', 'Summarise the review comments and list what is still open', { status: 'Thinking' }],
    ['speaking', 'Two comments are open. The first asks for a test of the retry path, the second is about naming, and neither blocks the merge today.', { status: 'Speaking' }],
    ['failed', 'This turn has stopped. Retry or open voice settings', { status: 'Retry needed', retryVisible: true }],
  ];
  for (const [phase, detail, more] of shows) {
    await update(owner, view(phase, detail, more));
    await until(phase, () => run(window, `document.getElementById('detail').textContent === ${JSON.stringify(detail)}`));
    for (let tick = 0; tick < 12; tick += 1) { overlay.level(phase === 'listening' ? 0.08 : 0); await delay(60); }
    const first = await painted();
    await until(`${phase} moves`, async () => (await painted()).hash !== first.hash);
    if (phase !== 'failed') assert.ok(first.b > first.r * 1.15, `${phase} is blue: ${JSON.stringify(first)}`);
    assert.equal(await run(window, `document.getElementById('retry').hidden`), phase !== 'failed');
    assert.equal(await run(window, `document.documentElement.scrollWidth <= innerWidth && document.getElementById('text').getBoundingClientRect().bottom <= document.getElementById('panel').getBoundingClientRect().bottom`), true, 'fits');
    if (shots) writeFileSync(join(shots, `${phase}.png`), (await window.webContents.capturePage()).toPNG());
  }

  await setMotion('reduce');
  const frames = () => run(window, 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  await frames();
  const still = await painted();
  await frames();
  assert.equal((await painted()).hash, still.hash, 'reduced motion keeps the orb still');
  debug.detach();

  for (const id of ['orb', 'retry']) await run(window, `document.getElementById('${id}').click()`);
  await until('actions', async () => (await actions()).length === 2);
  assert.deepEqual(await actions(), ['orb', 'retry']);
  assert.equal(await run(window, "document.getElementById('settings') === null"), true);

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
  await delay(900);
  assert.equal(owner.webContents.getBackgroundThrottling(), true, 'Stop restores normal scheduling for the visible owner');
  await checkVisibilityCycle('after Stop');

  // The same when the conversation ends while its window is minimized.
  await update(owner, view('listening', ''));
  await until('overlay over a minimized window', () => overlay.visible());
  owner.minimize();
  await delay(700);
  await update(owner, null);
  await until('overlay gone again', () => !overlay.visible());
  await delay(800);
  owner.restore();
  await delay(1500);
  assert.equal(await run(owner, 'document.hidden'), false, 'a restored page knows it is visible');
  assert.equal(owner.webContents.getBackgroundThrottling(), true, 'restoring the minimized owner restores normal scheduling');
  await checkVisibilityCycle('after restore');

  // Without its overlay a conversation ends.
  await update(owner, view('listening', ''));
  await until('second overlay', () => overlay.visible());
  find()!.destroy();
  await until('released', () => released === 1);
  await until('told the renderer', async () => (await actions()).filter(action => action === 'close').length === 2);

  // So does one whose page reloads.
  await update(owner, view('listening', ''));
  await until('third overlay', () => overlay.visible());
  const reloaded = once(owner.webContents, 'did-finish-load');
  owner.webContents.reload();
  await until('reload ends it', () => released === 2 && !find());

  await reloaded;

  if (process.platform === 'darwin') {
    await showOwner('after reload');
    assert.deepEqual(await actions(), [], 'the reloaded owner starts with no actions');
    await update(owner, view('listening', ''));
    await until('fourth overlay', () => overlay.visible());
    app.hide();
    await until('app and overlay hidden', () => app.isHidden() && !overlay.visible());
    await until('hiding the app ends the conversation', async () => (await actions()).at(-1) === 'close');
  }
  overlay.dispose();
  return { passed: true };
}

void runFixture(app, main);
