import { app, BrowserWindow } from 'electron';
import { runSettingsFixture } from './settings-screen-process.mjs';
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
app.commandLine.appendSwitch('disable-gpu');
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    const js = source => window.webContents.executeJavaScript(source);
    await window.loadURL(process.argv.find(value => value.startsWith('http://')));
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
    await until(`(() => {
      const rows = ${choices};
      const warning = rows[1].querySelector('[data-status="needs_auth"]');
      const invalidKey = rows[3].querySelector('[data-status="needs_auth"]');
      const popup = document.querySelector('.session-account-popup');
      return warning && invalidKey?.textContent.includes('Invalid or expired API key')
        && getComputedStyle(invalidKey).color === getComputedStyle(warning).color
        && getComputedStyle(warning).color !== getComputedStyle(rows[1].querySelector('small')).color
        && !popup.querySelector('.session-account-move, .session-account-auto svg') && !rows[2].draggable;
    })()`);
    await js(choices + '[1].click()');
    await until("!!document.querySelector('.pa-account-dialog[open] button[type=submit]')");
    await js("document.querySelector('.pa-account-dialog button[type=submit]').click()");
    await until("window.__accountAction?.join('/') === 'reconnect/Team' && !document.querySelector('dialog[open]')");
    await openAccounts();
    await js(choices + '[3].click()');
    await until("!!document.querySelector('.pa-account-dialog[open] input[type=password]')");
    await js("document.querySelector('.pa-account-dialog').dispatchEvent(new Event('cancel', { cancelable: true }))");
    await until("!document.querySelector('dialog[open]')");
    await openAccounts();
    const [x, y] = await js(`(() => {
      const rect = ${choices}[0].getBoundingClientRect();
      return [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
    })()`);
    window.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    for (let dx = 2; dx <= 72; dx += 2) {
      window.webContents.sendInputEvent({ type: 'mouseMove', x: x - dx, y, modifiers: ['leftButtonDown'] });
    }
    window.webContents.sendInputEvent({ type: 'mouseUp', x: x - 72, y, button: 'left', clickCount: 1 });
    await until(choices + "[0].draggable && !!" + choices + "[0].parentElement.querySelector('.session-account-remove')");
    await js(choices + '[0].click()');
    await until("!document.querySelector('.session-account-remove')");
    const slide = async () => {
      await js(choices + "[2].dispatchEvent(new WheelEvent('wheel', {deltaX: 54, bubbles: true}))");
      await until("!!document.querySelector('.session-account-remove')");
      await js("document.querySelector('.session-account-remove').click()");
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
    const move = async (from = 0, to = 1) => {
      await js(`window.__dragRow = (i, type) => ${choices}[i].dispatchEvent(new DragEvent(type,
        { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })); window.__dragRow(${from}, 'dragstart')`);
      await until(choices + '[' + from + '].dataset.dragging');
      await js(`window.__dragRow(${to}, 'dragover')`);
      await until(choices + '[' + to + '].dataset.drop === "' + (from < to ? 'after' : 'before') + '"');
      await js(`window.__dragRow(${to}, 'drop')`);
    };
    await js('window.__holdOrder = true');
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
    await js(choices + "[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))");
    await until(choices + "[0].title.includes('Team') && document.querySelector('.session-account-popup').ariaBusy === 'false'");
    await js(choices + '[0].click()');
    await until(rail + ".title.includes('Team') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    result.pinned = await js(choices + "[0].ariaPressed === 'true'");
    await js(choices + '[2].click()');
    await until("!!document.querySelector('.session-account-confirm')");
    await js("document.querySelector('.session-account-confirm button').click()");
    await until(choices + '.length === 4');
    result.cancelled = await js(rail + ".title.includes('Team')");
    await js(choices + '[2].click()');
    await until("!!document.querySelector('.session-account-confirm')");
    await js("document.querySelector('.session-account-confirm button:last-child').click()");
    await until(rail + ".title.includes('API key') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    result.metered = await js(choices + "[2].ariaPressed === 'true'");
    await js("document.querySelector('.session-account-auto').click()");
    await until(rail + ".title.includes('ChatGPT subscription') && " + rail + ".ariaExpanded === 'false'");
    await openAccounts();
    result.auto = await js("document.querySelector('.session-account-auto').ariaPressed === 'true' && " + choices + "[0].title.includes('Team')");
    await js(choices + '[3].click()');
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
