import { app, BrowserWindow } from 'electron';
import { configureFixtureWindow } from './electron-test-environment.mjs';
import { dragAccount, waitForAccountDrop } from './provider-account-drag.mjs';

const url = process.argv.find((argument) => argument.startsWith('http://') || argument.startsWith('https://'));
if (!url) throw new Error('fixture URL is required');

const testUserData = process.env.LINGXI_TEST_USER_DATA;
if (testUserData) app.setPath('userData', testUserData);
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function waitFor(webContents, expression, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await webContents.executeJavaScript(expression)) return;
    await delay(25);
  }
  throw new Error(`timed out waiting for: ${expression}`);
}

async function runCloseScenario(webContents) {
  await waitFor(webContents, `Boolean(document.querySelector('[data-testid^="provider-account-test-"]'))`);
  const checkInsets = async selector => {
    const ok = await webContents.executeJavaScript(`(() => {
      const inner = document.querySelector('.settings-content-inner');
      const header = document.querySelector('${selector}').getBoundingClientRect();
      const scroll = inner.closest('.settings-content-scroll');
      const bounds = scroll.getBoundingClientRect();
      const style = getComputedStyle(inner);
      return header.top === bounds.top + parseFloat(style.paddingTop) &&
        header.left === bounds.left + parseFloat(style.paddingLeft) &&
        Math.abs(bounds.left + scroll.clientWidth - header.right - parseFloat(style.paddingRight)) < 1;
    })()`);
    if (!ok) throw new Error('Unexpected shared padding for ' + selector);
  };
  await webContents.executeJavaScript("document.querySelector('.settings-provider-back').click()");
  await waitFor(webContents, 'Boolean(document.querySelector(".provider-directory-intro"))');
  await checkInsets('.provider-directory-intro');
  await webContents.executeJavaScript(`document.querySelector('.settings-content-scroll').scrollTo(0, 180);
    document.querySelector('[data-testid="provider-list-item-anthropic"]').click()`);
  await waitFor(webContents, 'Boolean(document.querySelector("button.pa-rank"))');
  await checkInsets('.provider-settings-content');
  await webContents.executeJavaScript("document.querySelector('button.pa-rank').focus()");
  const key = keyCode => {
    webContents.sendInputEvent({ type: 'keyDown', keyCode });
    webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  key('Space');
  await waitFor(webContents, 'Boolean(document.querySelector(".pa-account[data-dragging=true]"))');
  key('Escape');
  await waitForAccountDrop(webContents);
  await waitFor(webContents, 'Boolean(document.querySelector("button.pa-rank")) && !document.querySelector(".pa-account[data-dragging=true]")');
  // Exercise pointer hit testing inside the full settings shell, including its titlebar.
  const secondAccount = await webContents.executeJavaScript(`document.querySelectorAll('[data-testid^="provider-account-test-"]')[1].dataset.testid`);
  await dragAccount(webContents, 0, 1, '.pa-account-icon');
  await waitFor(webContents, `document.querySelector('[data-testid^="provider-account-test-"]')?.dataset.testid === '${secondAccount}' && !document.querySelector('button.pa-rank').disabled`);
  const connectionTestButtonState = await webContents.executeJavaScript('window.__settingsTransactionTest.connectionTestButtonState()');
  if (!connectionTestButtonState.exists || connectionTestButtonState.disabled) {
    throw new Error(`Anthropic connection-test prerequisites are not ready: ${JSON.stringify(connectionTestButtonState)}`);
  }
  await webContents.executeJavaScript('window.__settingsTransactionTest.startConnectionTest()');
  await waitFor(webContents, 'window.__settingsTransactionTest.connectionTestErrorVisible()');
  const connectionTestCalls = await webContents.executeJavaScript('window.__settingsTransactionTest.connectionTestCalls()');
  if (connectionTestCalls !== 1) throw new Error(`expected one rejected Anthropic connection test, observed ${connectionTestCalls}`);
  const connectionTestErrorBeforeDelete = await webContents.executeJavaScript('window.__settingsTransactionTest.connectionTestErrorVisible()');
  await webContents.executeJavaScript('window.__settingsTransactionTest.clearStoredCredential()');
  await waitFor(webContents, 'Boolean(document.querySelector("dialog[open] .pa-danger-button"))');
  await webContents.executeJavaScript('window.__settingsTransactionTest.confirmCredentialRemoval()');
  await waitFor(webContents, '!window.__settingsTransactionTest.connectionTestErrorVisible()');
  const connectionTestErrorAfterDelete = await webContents.executeJavaScript('window.__settingsTransactionTest.connectionTestErrorVisible()');
  await waitFor(webContents, '!document.querySelector("dialog[open] .pa-danger-button")');
  await webContents.executeJavaScript('window.__settingsTransactionTest.openAddAccount()');
  await waitFor(webContents, 'window.__settingsTransactionTest.connectionTestButtonState().providerCredentialField');
  await webContents.executeJavaScript('window.__settingsTransactionTest.startSave()');
  await waitFor(webContents, 'window.__settingsTransactionTest.state().persistencePending');
  const busyState = await webContents.executeJavaScript(`({
    closeDisabled: document.querySelector('button[aria-label="Back to app"]')?.disabled ?? true,
    state: window.__settingsTransactionTest.state(),
  })`);
  // The account form is modal while saving. Simulate the owning settings surface
  // being torn down by navigation/window lifecycle, not an impossible click
  // through that modal.
  await webContents.executeJavaScript('window.__settingsTransactionTest.closeOwner()');
  await waitFor(webContents, '!document.querySelector(\'[role="dialog"]\')');
  const afterClose = await webContents.executeJavaScript('window.__settingsTransactionTest.state()');
  await webContents.executeJavaScript('window.__settingsTransactionTest.switchSessionAndStartWork()');
  await waitFor(webContents, 'document.querySelector("[data-testid=\\"settings-transaction-owner\\"]")?.dataset.sessionId === "session-b"');
  await webContents.executeJavaScript('window.__settingsTransactionTest.resolvePersistence()');
  await waitFor(webContents, '!window.__settingsTransactionTest.state().persistencePending');
  const afterLateResult = await webContents.executeJavaScript('window.__settingsTransactionTest.state()');
  return { connectionTestErrorBeforeDelete, connectionTestErrorAfterDelete, busyState, afterClose, afterLateResult };
}

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, useContentSize: true, width: 900, height: 700, webPreferences: { sandbox: true } });
  try {
    await window.loadURL(url);
    const { webContents } = window;
    await configureFixtureWindow(window, { nativeInput: true });
    await waitFor(webContents, 'Boolean(window.__settingsTransactionTest && document.querySelector(\'[role="dialog"]\'))');
    const result = await runCloseScenario(webContents);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    if (!window.isDestroyed()) window.destroy();
    if (app.isReady()) await app.quit();
  }
}

main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`); app.exit(1); });
