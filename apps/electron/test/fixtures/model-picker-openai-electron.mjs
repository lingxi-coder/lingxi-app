import { app, BrowserWindow } from 'electron';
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
    result.current = await js(choices + "[0].ariaCurrent === 'true' && " + choices + "[3].title.includes('Google Gemini') && !!document.querySelector('.session-provider-connect')");
    await js("document.querySelector('.session-account-move').click()");
    await until(choices + "[0].title.includes('Team') && !" + choices + '[0].disabled');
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
    await window.loadURL(process.argv.find(value => value.startsWith('http://')) + '&credit-recovery');
    await until('Boolean(window.__composerDraftTest)');
    result.manualRecovery = await js(`(() => {
      const button = [...document.querySelectorAll('button')].find(el => el.textContent === 'Switch to ChatGPT subscription');
      if (!button || window.__selectedModel) return false;
      button.click();
      return window.__selectedModel === 'openai-chatgpt/gpt-6.1-sol' && !window.__composerDraftTest.openedSettings().length;
    })()`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally { window.destroy(); }
}
main().then(() => app.quit(), error => { process.stderr.write(`${error.stack}\n`); app.exit(1); });
