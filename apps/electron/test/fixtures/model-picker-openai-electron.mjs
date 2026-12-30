import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow } from './electron-test-environment.mjs';
import { runSettingsFixture } from './settings-screen-process.mjs';
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    const js = source => window.webContents.executeJavaScript(source);
    await window.loadURL(process.argv.find(value => value.startsWith('http://')));
    await configureFixtureWindow(window, { nativeInput: true });
    // Exercise the real swipe spring before the reduced-motion case below.
    const debug = window.webContents.debugger;
    await debug.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    const until = async expression => {
      const deadline = Date.now() + 8000;
      while (!await js(expression)) { if (Date.now() > deadline) throw new Error(`Missing state: ${expression}`); await new Promise(resolve => setTimeout(resolve, 20)); }
    };
    await until('Boolean(window.__composerDraftTest)');
    await js(`document.querySelector('button[aria-label^="Model: "]').click()`);
    await until(`Boolean(document.querySelector('[aria-label="Model settings"]'))`);
    await js(`Array.from(document.querySelectorAll('[role="menuitem"]')).find(button => button.textContent.trim().startsWith('Model')).click()`);
    await until(`Boolean(document.querySelector('[aria-label="Available models"]'))`);
    const result = await js(`(() => {
      const list = document.querySelector('[aria-label="Available models"]');
      const sections = list.querySelectorAll('section');
      const first = list.querySelector('[role="menuitemradio"]');
      const grouped = sections.length === 1 && document.getElementById(sections[0].getAttribute('aria-labelledby'))?.textContent === 'OpenAI';
      const labels = Array.from(list.querySelectorAll('[role="menuitemradio"]'), row => row.textContent.trim());
      const merged = first && !first.disabled && !/ChatGPT subscription|API key/.test(list.textContent);
      first.click();
      return { grouped, labels, merged };
    })()`);
    await until(`window.__selectedModel === 'openai-chatgpt/gpt-6.1-sol'`);
    result.selectedOAuth = await js(`window.__selectedModel === 'openai-chatgpt/gpt-6.1-sol'`);
    const rail = "document.querySelector('.desktop-rail-model')";
    const choices = "document.querySelectorAll('.session-account-choice')";
    const choice = index => `${choices}[${index}]`;
    const row = index => `${choice(index)}.closest('.session-account-row')`;
    const models = index => `${row(index)}.querySelectorAll('.session-account-model')`;
    const remove = index => `${row(index)}.querySelector('.session-account-remove:enabled')`;
    const noExpanded = "!document.querySelector('.session-account-choice[aria-expanded=true]')";
    const center = async index => {
      await until(`(() => {
        const button = ${choice(index)};
        if (button.disabled || ${row(index)}.getAnimations().length || document.querySelector('.session-account-popup').getAnimations().length) return false;
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2));
        return hit?.closest('.session-account-choice') === button;
      })()`);
      return js(`(() => {
        const rect = ${choice(index)}.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      })()`);
    };
    const mouse = (type, point) => window.webContents.sendInputEvent({ type, ...point,
      ...(type === 'mouseMove' ? { modifiers: ['leftButtonDown'] } : { button: 'left', clickCount: 1 }) });
    const escape = () => {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    };
    const expand = async index => {
      if (await js(`${choice(index)}.ariaExpanded !== 'true'`)) await js(`${choice(index)}.click()`);
      await until(`${choice(index)}.ariaExpanded === 'true'`);
    };
    const selectModel = async (index, option = 0) => {
      await expand(index);
      await until(`${models(index)}[${option}]?.disabled === false`);
      await js(`${models(index)}[${option}].click()`);
    };
    const reconnect = async index => {
      await expand(index);
      const button = `${row(index)}.querySelector('.session-account-reconnect')`;
      await until(`${button}?.disabled === false`);
      await js(`${button}.click()`);
    };
    const openAccounts = async () => {
      await js(rail + '.click()');
      await until(choices + '.length === 4 && !' + choices + '[1].disabled');
    };
    await openAccounts();
    await until(choices + "[0].title.includes('Ari')");
    await until(choices + "[0].textContent.includes('5 h 21% used') && " + choices + "[0].textContent.includes('Weekly 63% used')");
    await until(choices + "[1].textContent.includes('Reconnect') && " + choices + "[2].textContent.includes('work@example.test')");
    await until(choices + "[2].textContent.includes('2.4k tokens') && " + choices + "[3].textContent.includes('30 days · —')");
    await until(choices + "[2].textContent.includes('Session usage · 17 in · 7 out · $1.00') && !" + choices + "[3].textContent.includes('Session usage')");
    await until(choices + "[0].querySelector('strong').textContent === 'Ari' && " + choices + "[0].querySelectorAll('.session-limit-track').length === 2");
    await until(choices + "[0].querySelector('.session-limit-track span').style.width === '21%'");
    await until(`(() => {
      const usage = ${choices}[2].querySelector('.session-usage');
      return usage?.textContent.includes('API key') && usage.textContent.includes('30 days · 2.4k tokens')
        && usage.title === 'Recorded on this device' && usage.scrollWidth <= usage.clientWidth + 1;
    })()`);
    result.current = await js(choices + "[0].ariaCurrent === 'true' && " + choices + "[3].title.includes('Google Gemini') && !!document.querySelector('.session-provider-connect')");
    result.aligned = await js(`(() => {
      const icons = [...document.querySelectorAll('.session-provider-connect > .desktop-rail-model-brand')];
      const left = icons[0].offsetLeft;
      return icons.length > 1 && icons.every(icon => {
        const mark = icon.querySelector('.provider-brand-mark');
        return icon.offsetWidth === 21 && icon.offsetHeight === 21 && icon.offsetLeft === left
          && (!mark || (mark.offsetWidth === mark.offsetHeight && mark.offsetWidth >= 18 && mark.offsetWidth <= 22));
      });
    })()`);
    await until(`(() => {
      const rows = ${choices};
      const warning = rows[1].querySelector('[data-status="needs_auth"]');
      const invalidKey = rows[3].querySelector('[data-status="needs_auth"]');
      const popup = document.querySelector('.session-account-popup');
      return warning && invalidKey?.textContent.includes('Invalid or expired API key')
        && getComputedStyle(invalidKey).color === getComputedStyle(warning).color
        && getComputedStyle(warning).color !== getComputedStyle(rows[1].querySelector('small')).color
        && !popup.querySelector('.session-account-move, .session-account-auto svg')
        && rows[0].dataset.sortable === 'true' && rows[2].dataset.sortable !== 'true';
    })()`);
    const first = await center(0);
    mouse('mouseDown', first);
    mouse('mouseUp', first);
    await until(`${choice(0)}.ariaExpanded === 'true' && ${models(0)}.length === 2`);
    result.options = await js(`Array.from(${models(0)}, button => button.textContent.trim())`);
    await js(`${choice(0)}.dispatchEvent(new WheelEvent('wheel', {deltaX: -16, bubbles: true}))`);
    await until(`${choice(0)}.ariaExpanded === 'true'`);
    await js(`${choice(0)}.click()`);
    await until(noExpanded);
    await expand(2);
    await until(`${models(2)}.length > 0`);
    result.disclosure = await js(`${rail}.title.includes('Ari') && !document.querySelector('.session-account-confirm')
      && document.querySelector('.session-account-auto').ariaPressed === 'true'`);
    escape();
    await until(`${rail}.ariaExpanded === 'true' && ${noExpanded}`);
    await reconnect(1);
    await until("!!document.querySelector('.pa-account-dialog[open] button[type=submit]')");
    await js("document.querySelector('.pa-account-dialog button[type=submit]').click()");
    await until("window.__accountAction?.join('/') === 'reconnect/Team' && !document.querySelector('dialog[open]')");
    await openAccounts();
    await reconnect(3);
    await until("!!document.querySelector('.pa-account-dialog[open] input[type=password]')");
    await js("document.querySelector('.pa-account-dialog').dispatchEvent(new Event('cancel', { cancelable: true }))");
    await until("!document.querySelector('dialog[open]')");
    await openAccounts();
    const { x, y } = await center(0);
    const left = `${choice(0)}.getBoundingClientRect().left`;
    const origin = await js(left);
    mouse('mouseDown', { x, y });
    mouse('mouseMove', { x: x - 24, y });
    await until(`${left} < ${origin - 10} && ${left} > ${origin - 35} && !${remove(0)}`);
    mouse('mouseMove', { x: x - 72, y });
    mouse('mouseUp', { x: x - 72, y });
    await until(`!!${remove(0)} && ${noExpanded}`);
    await until(`${choice(0)}.querySelector('strong').getBoundingClientRect().left >= ${origin}`);
    mouse('mouseDown', { x, y });
    mouse('mouseUp', { x, y });
    await until(`!${remove(0)} && Math.abs(${left} - ${origin}) < 1 && ${noExpanded}`);
    // Switch strips and grab the first one again before its close spring finishes.
    await js(`for (const i of [0, 1, 0]) ${choices}[i].dispatchEvent(new WheelEvent('wheel', {deltaX: 54, bubbles: true}))`);
    await until(`!!${remove(0)} && !${remove(1)} && ${left} <= ${origin - 53}`);
    await js(`${choice(0)}.dispatchEvent(new WheelEvent('wheel', {deltaX: -90, bubbles: true}))`);
    await until(`!${remove(0)} && Math.abs(${left} - ${origin}) < 1 && ${noExpanded}`);
    await js(`${choice(2)}.dispatchEvent(new WheelEvent('wheel', { deltaX: 60, deltaY: 120, bubbles: true }))`);
    result.verticalWheel = await js(`!${remove(2)} && Math.abs(${choice(2)}.getBoundingClientRect().left - ${origin}) < 1`);
    const slide = async () => {
      await js(choices + "[2].dispatchEvent(new WheelEvent('wheel', {deltaX: 54, bubbles: true}))");
      await until(`!!${remove(2)}`);
      await js(`${remove(2)}.click()`);
      await until("document.querySelector('dialog[open] #pa-remove-title')?.textContent.includes('Work')");
    };
    await slide();
    await js("document.querySelector('dialog[open] footer button').click()");
    await until("!document.querySelector('dialog[open]') && window.__accountAction.join('/') === 'reconnect/Team'");
    await openAccounts();
    await slide();
    await js("document.querySelector('dialog[open] .pa-danger-button').click()");
    await until("window.__accountAction.join('/') === 'remove/Work' && !document.querySelector('dialog[open]')");
    await openAccounts();
    const move = async (from = 0, to = 1, cancel = false) => {
      const start = await center(from);
      const end = await center(to);
      const dragging = `${row(from)}.dataset.dragging === 'true'`;
      const top = `${choice(from)}.getBoundingClientRect().top`;
      const before = await js(top);
      mouse('mouseDown', start);
      await until(dragging);
      mouse('mouseMove', end);
      await until(`Math.abs(${top} - ${before}) > 15`);
      if (cancel) {
        escape();
        await until(`!(${dragging})`);
      }
      mouse('mouseUp', end);
      await until(`!${row(from)}.matches('[data-dragging=true]') && ${noExpanded}`);
    };
    await js('window.__holdOrder = true');
    await move(0, 1, true);
    result.cancelledDrag = await js(`!${remove(0)} && !window.__finishOrder && ${choice(0)}.title.includes('Ari')`);
    await move();
    await until(choices + "[0].title.includes('Team') && !!window.__finishOrder");
    await move(1, 0);
    await until(choices + "[0].title.includes('Ari')");
    await js('window.__finishOrder(true)');
    await until(choices + "[0].title.includes('Ari') && document.querySelector('.session-account-popup').ariaBusy === 'false'");
    await js('window.__holdOrder = true');
    await move();
    await until(choices + "[0].title.includes('Team') && !!window.__finishOrder");
    await js('window.__finishOrder(false)');
    await until(choices + "[0].title.includes('Ari') && !!document.querySelector('.session-account-note[role=alert]')");
    const touch = (type, point) => debug.sendCommand('Input.dispatchTouchEvent', {
      type, touchPoints: point ? [point] : [],
    });
    const touchStart = await center(0), touchEnd = await center(1);
    // Moving before the hold threshold leaves vertical panning to Chromium.
    await touch('touchStart', touchEnd);
    await touch('touchMove', touchStart);
    await until("document.querySelector('.session-provider-list').scrollTop > 0");
    await touch('touchCancel');
    await js("document.querySelector('.session-provider-list').scrollTop = 0");
    await until(`${choice(0)}.title.includes('Ari') && ${noExpanded}`);
    await touch('touchStart', touchStart);
    await until(`${row(0)}.dataset.dragging === 'true'`);
    await touch('touchMove', touchEnd);
    await touch('touchEnd');
    await until(choices + "[0].title.includes('Team') && document.querySelector('.session-account-popup').ariaBusy === 'false'");
    await until(noExpanded);
    await move(0, 1);
    await until(choices + "[0].title.includes('Ari') && document.querySelector('.session-account-popup').ariaBusy === 'false'");
    await js(choices + "[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))");
    await until(choices + "[0].title.includes('Team') && document.querySelector('.session-account-popup').ariaBusy === 'false'");
    await expand(0);
    await until(`${models(0)}.length === 1`);
    result.teamOptions = await js(`Array.from(${models(0)}, button => button.textContent.trim())`);
    await selectModel(0);
    await until(rail + ".title.includes('Team') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    await expand(0);
    result.pinned = await js(`${models(0)}[0].ariaPressed === 'true'`);
    await js(`${choice(0)}.click()`);
    await until(`!${row(0)}.querySelector('.session-account-options')`);
    await move(0, 1);
    await until(`${choice(1)}.title.includes('Team') && ${choice(1)}.ariaCurrent === 'true'
      && document.querySelector('.session-account-auto').ariaPressed === 'false'`);
    await move(1, 0);
    await until(`${choice(0)}.title.includes('Team') && ${choice(0)}.ariaCurrent === 'true'
      && document.querySelector('.session-account-popup').ariaBusy === 'false'`);
    await selectModel(2);
    await until("!!document.querySelector('.session-account-confirm')");
    await js("document.querySelector('.session-account-confirm button').click()");
    await until(choices + '.length === 4');
    result.cancelled = await js(rail + ".title.includes('Team')");
    await selectModel(2);
    await until("!!document.querySelector('.session-account-confirm')");
    await js("document.querySelector('.session-account-confirm button:last-child').click()");
    await until(rail + ".title.includes('API key') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    await expand(2);
    result.metered = await js(`${models(2)}[0].ariaPressed === 'true'`);
    await js("document.querySelector('.session-account-auto').click()");
    await until(rail + ".title.includes('ChatGPT subscription') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    result.auto = await js("document.querySelector('.session-account-auto').ariaPressed === 'true' && " + choices + "[0].title.includes('Team')");
    await selectModel(3);
    await until("!!document.querySelector('.session-account-confirm')");
    await js("document.querySelector('.session-account-confirm button:last-child').click()");
    await until(rail + ".title.includes('Gemini Pro') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    result.crossProvider = await js(choices + "[0].ariaCurrent === 'true' && " + choices + "[0].title.includes('Studio') && " + rail + ".title.includes('Google Gemini')");
    result.noSettings = await js('window.__composerDraftTest.openedSettings().length === 0');
    await window.loadURL(process.argv.find(value => value.startsWith('http://')) + '&quota-status');
    await until('Boolean(window.__composerDraftTest)');
    await openAccounts();
    for (const [theme, warn, danger] of [['dark', 'rgb(255, 185, 92)', 'rgb(255, 149, 142)'],
      ['light', 'rgb(129, 85, 0)', 'rgb(186, 26, 26)']]) {
      await js(`window.__composerDraftTest.setTheme('${theme}')`);
      await until(`(() => {
        const missing = document.querySelector('.session-account-choice [data-status="limits_unavailable"]');
        const exhausted = document.querySelector('.session-account-choice [data-status="quota_exhausted"]');
        return missing?.textContent === 'Limits unavailable' && exhausted?.textContent === 'Quota exhausted'
          && getComputedStyle(missing).color === '${danger}' && getComputedStyle(exhausted).color === '${warn}';
      })()`);
    }
    await debug.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await expand(0);
    await until(`!${row(0)}.querySelector('.session-account-options').getAnimations().length`);
    await selectModel(0, 1);
    await until(`${rail}.title.includes('GPT 6 Astra') && ${rail}.ariaExpanded === 'false'`);
    await window.loadURL(process.argv.find(value => value.startsWith('http://')) + '&credit-recovery');
    await until('Boolean(window.__composerDraftTest)');
    result.manualRecovery = await js(`(() => {
      const button = [...document.querySelectorAll('button')].find(el => el.textContent === 'Switch to ChatGPT subscription');
      if (!button || window.__selectedModel) return false;
      button.click();
      return window.__selectedModel === 'openai-chatgpt/gpt-6.1-sol' && !window.__composerDraftTest.openedSettings().length;
    })()`);
    return result;
  } finally { window.destroy(); }
}
runSettingsFixture(app, main);
