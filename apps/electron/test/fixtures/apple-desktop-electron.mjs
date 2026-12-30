import { app, BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const url = process.argv.find(value => value.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const errors = [];
const accessibility = [];
let checksPassed = true;
async function main() {
await app.whenReady();
const window = new BrowserWindow({ show: false, width: 1280, height: 850, useContentSize: true, webPreferences: { sandbox: true } });
window.webContents.on('console-message', details => {
  if (details.level === 'error' || details.level === 3) errors.push(details.message);
});
const run = script => window.webContents.executeJavaScript(script);
async function wait(expression) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) { if (await run(expression)) return; await delay(50); }
  throw new Error(`Timed out: ${expression}\n${await run('document.body.innerText')}`);
}
const output = process.env.LINGXI_VISUAL_OUTPUT;
mkdirSync(output, { recursive: true });
try {
  for (const theme of ['light', 'dark']) {
    await window.loadURL(`${url}?theme=${theme}`);
    await wait(`document.querySelector('[contenteditable]') && document.body.innerText.includes('Refine desktop experience')`);
    window.webContents.sendInputEvent({ type: 'mouseMove', x: 900, y: 120 });
    await delay(250);
    const chrome = await run(`(() => {
      const sidebar = document.querySelector('.desktop-sidebar').getBoundingClientRect();
      const create = document.querySelector('.sidebar-new-chat').getBoundingClientRect();
      return { brandCount: document.querySelectorAll('.desktop-sidebar-brand').length, createInset: create.top - sidebar.top };
    })()`);
    const chromePassed = chrome.brandCount === 1 && chrome.createInset >= 0 && chrome.createInset < 32;
    checksPassed &&= chromePassed;
    accessibility.push({ theme, name: 'single-window-toolbar', passed: chromePassed, ...chrome });
    writeFileSync(join(output, `desktop-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    // The session menu is portaled to body. It must retain the app appearance
    // and be usable and dismissible without moving a pointer over the sidebar.
    const key = key => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: ${JSON.stringify(key)}, bubbles: true, cancelable: true
    }))`);
    await run(`document.querySelector('.sidebar-session-row > button').focus()`);
    await key('ContextMenu');
    await wait(`document.activeElement.closest('.session-actions-menu')`);
    await key('End');
    const menuCheck = await run(`(() => {
      const menu = document.querySelector('.session-actions-menu');
      const bounds = menu.getBoundingClientRect();
      const buttons = [...menu.querySelectorAll('button:enabled')];
      return {
        appearance: getComputedStyle(menu).colorScheme,
        moved: buttons.length > 1 && document.activeElement === buttons.at(-1),
        fits: bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight,
      };
    })()`);
    await delay(120);
    writeFileSync(join(output, `session-menu-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    await key('Escape');
    await wait(`!document.querySelector('.session-actions-menu') && document.activeElement.matches('.sidebar-session-row > button')`);
    const sidebarMenuPassed = menuCheck.appearance === theme && menuCheck.moved && menuCheck.fits;
    accessibility.push({ theme, name: 'sidebar-menu-theme-and-keyboard', passed: sidebarMenuPassed, ...menuCheck });
    checksPassed &&= sidebarMenuPassed;
    await wait(`document.querySelector('.projects-sidebar-heading [aria-label="Add project"]')?.tabIndex === 0`);
    const projectHeadingPassed = await run(`(() => {
      const buttons = document.querySelectorAll('.projects-sidebar-heading button');
      buttons[0].focus();
      return buttons.length === 1 && !buttons[0].hasAttribute('aria-haspopup') && document.activeElement === buttons[0];
    })()`);
    accessibility.push({ theme, name: 'projects-heading-add-only', passed: projectHeadingPassed });
    checksPassed &&= projectHeadingPassed;
    await run(`document.activeElement.blur()`);
    const actionCheck = await run(`(() => {
      const row = document.querySelector('.sidebar-session-row');
      const rect = row.getBoundingClientRect();
      return [...row.querySelectorAll('.sidebar-row-action')].map(button => {
        button.dataset.visible = 'true';
        const action = button.getBoundingClientRect();
        const icon = button.querySelector('svg').getBoundingClientRect();
        return { rowCenterDelta: Math.abs((action.top + action.bottom - rect.top - rect.bottom) / 2), iconCenterDelta: Math.max(Math.abs((action.top + action.bottom - icon.top - icon.bottom) / 2), Math.abs((action.left + action.right - icon.left - icon.right) / 2)) };
      });
    })()`);
    const actionsPassed = actionCheck.length === 2 && actionCheck.every(check => check.rowCenterDelta <= .5 && check.iconCenterDelta <= .5);
    accessibility.push({ theme, name: 'sidebar-action-centering', passed: actionsPassed, actions: actionCheck });
    checksPassed &&= actionsPassed;
    await delay(150);
    writeFileSync(join(output, `sidebar-actions-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    window.webContents.debugger.attach('1.3');
    for (const [name, value] of [['prefers-reduced-motion', 'reduce'], ['prefers-reduced-transparency', 'reduce'], ['prefers-contrast', 'more']]) {
      await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name, value }] });
      const check = await run(`(() => {
        const sidebar = getComputedStyle(document.querySelector('.desktop-sidebar'));
        const button = getComputedStyle(document.querySelector('button'));
        return { matched: matchMedia('(${name}: ${value})').matches, backdrop: sidebar.backdropFilter, background: sidebar.backgroundColor, transition: button.transitionDuration, outline: button.outlineStyle, border: sidebar.borderRightColor, color: sidebar.color };
      })()`);
      const passed = check.matched && (name === 'prefers-reduced-motion' ? check.transition.split(',').every(value => parseFloat(value) === 0) : name === 'prefers-reduced-transparency' ? check.backdrop === 'none' && !check.background.startsWith('rgba') : check.outline === 'solid' && check.backdrop === 'none');
      accessibility.push({ theme, name, passed, ...check });
      checksPassed &&= passed;
    }
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    window.webContents.debugger.detach();
    await run(`(() => {
      const editor = document.querySelector('[contenteditable="true"]');
      editor.focus();
      editor.textContent = 'Refine the desktop interface with native macOS details.';
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    })()`);
    await delay(200);
    writeFileSync(join(output, `composer-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    await run(`(() => {
      const editor = document.querySelector('[contenteditable="true"]');
      editor.textContent = 'A long draft that needs a contained scrollbar.\\n'.repeat(30);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    })()`);
    await delay(200);
    const inputCheck = await run(`(() => {
      const editor = document.querySelector('.beta-rich-prompt');
      const input = document.querySelector('.composer-input-view');
      const frame = document.querySelector('.beta-composer').getBoundingClientRect();
      const rect = editor.getBoundingClientRect();
      return { scrollable: editor.scrollHeight > editor.clientHeight, insetRight: frame.right - rect.right, insetTop: rect.top - frame.top, clipped: getComputedStyle(input).overflow === 'hidden' };
    })()`);
    checksPassed &&= inputCheck.scrollable && inputCheck.insetRight >= 6 && inputCheck.insetTop >= 6 && inputCheck.clipped;
    accessibility.push({ theme, name: 'composer-scrollbar-contained', ...inputCheck });
    writeFileSync(join(output, `composer-scroll-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    window.webContents.debugger.attach('1.3');
    await window.webContents.debugger.sendCommand('DOM.enable');
    await window.webContents.debugger.sendCommand('CSS.enable');
    const { root } = await window.webContents.debugger.sendCommand('DOM.getDocument');
    // The painted send action changes its fill on keyboard focus. The outer button is transparent.
    const idleFill = await run(`getComputedStyle(document.querySelector('.composer-action-icon[data-action="send"]')).backgroundColor`);
    const { nodeId } = await window.webContents.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'button[aria-label="Send prompt"]' });
    await window.webContents.debugger.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
    await run(`document.querySelector('button[aria-label="Send prompt"]').focus()`);
    await delay(150);
    const sendCheck = await run(`(() => {
      const send = document.querySelector('button[aria-label="Send prompt"]');
      const style = getComputedStyle(send.querySelector('.composer-action-icon'));
      const luminance = color => {
        const channels = color.match(/[0-9.]+/g).slice(0, 3).map(Number).map(value => {
          const normalized = color.startsWith('color(srgb') ? value : value / 255;
          return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      };
      const foreground = luminance(style.color);
      const background = luminance(style.backgroundColor);
      return {
        focusVisible: !send.disabled && document.activeElement === send && send.matches(':focus-visible'),
        foreground: style.color, background: style.backgroundColor,
        contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
      };
    })()`);
    const sendPassed = idleFill === (theme === 'light' ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)')
      && sendCheck.focusVisible && sendCheck.background !== idleFill
      && sendCheck.background !== 'rgba(0, 0, 0, 0)' && sendCheck.contrast >= 4.5;
    accessibility.push({ theme, name: 'primary-send-focus-and-contrast', passed: sendPassed, idleFill, ...sendCheck });
    checksPassed &&= sendPassed;
    writeFileSync(join(output, `send-focus-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    await window.webContents.debugger.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
    window.webContents.debugger.detach();
    await run(`document.querySelector('button[title="Archive chat"]').click()`);
    await wait(`document.querySelector('[role="dialog"][aria-label="Archive chat"]') && !document.body.innerText.includes('Checking scheduled tasks')`);
    await delay(250);
    const archiveReady = await run(`(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Archive chat"]');
      const text = dialog.querySelector('.desktop-dialog-body > p');
      const actions = dialog.querySelector('.desktop-dialog-actions');
      return !dialog.querySelector('[role="alert"]') && !dialog.querySelector('.desktop-dialog-action--primary').disabled
        && actions.getBoundingClientRect().top - text.getBoundingClientRect().bottom >= 16;
    })()`);
    accessibility.push({ theme, name: 'archive-preflight', passed: archiveReady });
    checksPassed &&= archiveReady;
    writeFileSync(join(output, `archive-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    await run(`document.querySelector('button[aria-label="Close archive dialog"]').click()`);
    await run(`window.applicationMenuAction('settings')`);
    await wait(`document.querySelector('[data-nav-page="general"]')`);
    await delay(250);
    writeFileSync(join(output, `settings-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    const menuPassed = await run(`Boolean(document.querySelector('[data-nav-page="general"]')) && Boolean(document.activeElement.closest('[role="dialog"]'))`);
    checksPassed &&= menuPassed;
    accessibility.push({ theme, name: 'application-menu-settings', passed: menuPassed });
    await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await wait(`!document.querySelector('[data-nav-page="general"]')`);
    window.setContentSize(900, 600);
    await delay(200);
    const fit = await run(`(() => {
      const selectors = ['.desktop-window-toolbar', '.desktop-sidebar', '.beta-composer'];
      return selectors.every(selector => { const r = document.querySelector(selector).getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; });
    })()`);
    accessibility.push({ theme, name: 'minimum-window-fit', passed: fit });
    checksPassed &&= fit;
    writeFileSync(join(output, `desktop-minimum-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    await run(`document.querySelector('[aria-label="Scheduled tasks"]').click()`);
    await wait(`Boolean(document.querySelector('.scheduled-create-button'))`);
    await run(`document.querySelector('.scheduled-create-button').click()`);
    await wait(`Boolean(document.querySelector('.scheduled-detail'))`);
    await delay(200);
    const taskFit = await run(`(() => {
      const editor = document.querySelector('.scheduled-detail');
      const root = editor.closest('.scheduled-tasks').getBoundingClientRect();
      const detail = editor.getBoundingClientRect();
      const sidebar = document.querySelector('.scheduled-master').getBoundingClientRect();
      return detail.width > 0 && detail.left >= root.left && detail.right <= root.right + 1
        && detail.right <= innerWidth + 1 && sidebar.right <= detail.left + 1;
    })()`);
    accessibility.push({ theme, name: 'task-editor-with-sidebar-fit', passed: taskFit });
    checksPassed &&= taskFit;
    writeFileSync(join(output, `scheduled-minimum-${theme}.png`), (await window.webContents.capturePage()).toPNG());
    window.setContentSize(1280, 850);
  }
  writeFileSync(join(output, 'runtime-errors.json'), JSON.stringify(errors, null, 2));
  writeFileSync(join(output, 'accessibility-checks.json'), JSON.stringify(accessibility, null, 2));
  console.log(JSON.stringify({ output, errors, accessibility }));
  if (errors.length || !checksPassed) process.exitCode = 1;
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  if (process.exitCode) app.exit(1);
  else app.quit();
}

}
void main().catch(error => { console.error(error); app.exit(1); });
