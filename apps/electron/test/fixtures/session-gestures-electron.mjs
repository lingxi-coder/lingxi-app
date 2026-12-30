import { configureFixtureWindow } from './electron-test-environment.mjs';
import assert from 'node:assert/strict';
import { app, BrowserWindow } from 'electron';

const url = process.argv.find(argument => argument.startsWith('http://'));
if (!url || !process.env.LINGXI_TEST_USER_DATA) throw new Error('fixture URL and isolated user data required');
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { sandbox: true, backgroundThrottling: false } });
  let inputPhase = 'startup';
  let lastSentMouse = null;
  const inputTrace = [];
  const traceInput = (kind, details = {}) => {
    inputTrace.push({ at: Date.now(), phase: inputPhase, kind, focused: window.isFocused(),
      ...(process.platform === 'darwin' ? { appActive: app.isActive() } : {}), ...details });
    if (inputTrace.length > 120) inputTrace.shift();
  };
  window.on('focus', () => traceInput('window-focus'));
  window.on('blur', () => traceInput('window-blur'));
  window.webContents.on('before-mouse-event', (_event, mouse) => traceInput('before-mouse-event', {
    type: mouse.type, x: mouse.x, y: mouse.y, globalX: mouse.globalX, globalY: mouse.globalY,
    button: mouse.button, clickCount: mouse.clickCount,
  }));
  window.webContents.on('input-event', (_event, input) => traceInput('webContents-input-event', {
    type: input.type, x: input.x, y: input.y, key: input.key, button: input.button,
  }));
  try {
    await window.loadURL(url);
    // Hidden Xvfb windows can defer a native pointermove beyond the row's
    // long-press deadline, turning a drag into a menu before the move arrives.
    await configureFixtureWindow(window, { nativeInput: true });
    const run = script => window.webContents.executeJavaScript(script);
    await run(`(() => {
      window.sessionGesturesInputTrace = [];
      for (const type of ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'pointerover', 'pointerout',
        'mousedown', 'mouseup', 'mousemove', 'mouseover', 'mouseout', 'click', 'contextmenu']) {
        document.addEventListener(type, event => {
          const target = event.target instanceof Element ? event.target : null;
          const session = target?.closest('[data-session-id]');
          const menu = target?.closest('[role="menu"]');
          const trace = window.sessionGesturesInputTrace;
          trace.push({ at: Date.now(), type, trusted: event.isTrusted, targetTag: target?.tagName,
            targetClass: typeof target?.className === 'string' ? target.className : '',
            sessionId: session?.dataset.sessionId, menuLabel: menu?.getAttribute('aria-label'),
            clientX: event.clientX, clientY: event.clientY, pointerId: event.pointerId,
            button: event.button, buttons: event.buttons, documentHasFocus: document.hasFocus() });
          if (trace.length > 120) trace.shift();
        }, true);
      }
    })()`);
    const diagnosticSnapshot = async () => {
      let renderer;
      try {
        renderer = await run(`(() => {
          const lastSentMouse = ${JSON.stringify(lastSentMouse)};
          const rect = element => {
            if (!element) return null;
            const bounds = element.getBoundingClientRect();
            return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
          };
          const rows = [...document.querySelectorAll('.sidebar-tree-row')].map(row => {
            const button = row.querySelector('[data-session-id]');
            return { sessionId: button?.dataset.sessionId, title: button?.title,
              rowBounds: rect(row), buttonBounds: rect(button), rowHovered: row.matches(':hover'),
              buttonHovered: button?.matches(':hover'), dragging: row.dataset.dragging,
              dragTarget: row.dataset.dragTarget };
          });
          const hit = lastSentMouse ? document.elementFromPoint(lastSentMouse.x, lastSentMouse.y) : null;
          return {
            documentHasFocus: document.hasFocus(),
            layout: ['.desktop-navigation', '.desktop-body', '.desktop-surface', '.desktop-sidebar', '.desktop-sidebar-list'].map(selector => {
              const element = document.querySelector(selector);
              const style = element && getComputedStyle(element);
              return { selector, bounds: rect(element), overflow: style?.overflow, pointerEvents: style?.pointerEvents,
                visibility: style?.visibility, opacity: style?.opacity, zIndex: style?.zIndex, inert: element?.inert,
                backdropFilter: style?.backdropFilter, transform: style?.transform };
            }),
            hitStack: lastSentMouse && document.elementsFromPoint(lastSentMouse.x, lastSentMouse.y).map(element => ({
              tag: element.tagName, className: typeof element.className === 'string' ? element.className : '',
            })),
            activeElement: document.activeElement && { tag: document.activeElement.tagName,
              ariaLabel: document.activeElement.getAttribute('aria-label'),
              sessionId: document.activeElement.dataset?.sessionId },
            lastSentMouse, hitTarget: hit && { tag: hit.tagName, className: typeof hit.className === 'string' ? hit.className : '',
              sessionId: hit.closest?.('[data-session-id]')?.dataset.sessionId,
              menuLabel: hit.closest?.('[role="menu"]')?.getAttribute('aria-label') },
            rows,
            menus: [...document.querySelectorAll('[role="menu"]')].map(menu => ({
              role: menu.getAttribute('role'), ariaLabel: menu.getAttribute('aria-label'),
              className: menu.className, text: menu.innerText, bounds: rect(menu) })),
            pointerEvents: window.sessionGesturesInputTrace.slice(-100),
          };
        })()`);
      } catch (error) {
        renderer = { snapshotError: String(error) };
      }
      return {
        phase: inputPhase,
        browserWindowFocused: window.isFocused(),
        ...(process.platform === 'darwin' ? { appActive: app.isActive() } : {}),
        mainInputEvents: inputTrace.slice(-100),
        renderer,
      };
    };
    const focusForInput = async phase => {
      inputPhase = phase;
      traceInput('focus-request');
      // The CI desktop maps native input windows. Hidden macOS fixtures
      // still use emulated focus to isolate them from the system pointer.
      await wait('document.hasFocus()');
      traceInput('emulated-focus-confirmed');
    };
    const wait = async expression => {
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) { if (await run(expression)) return; await delay(20); }
      const snapshot = await diagnosticSnapshot();
      throw new Error(`Timed out: ${expression}\ndiagnostics=${JSON.stringify(snapshot)}\n${await run('document.body.innerText')}`);
    };
    const selector = id => `document.querySelector('[data-session-id="${id}"]')`;
    const point = id => run(`(() => { const r = ${selector(id)}.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    const hitTargetExpression = id => `(() => {
      const button = ${selector(id)};
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2));
      return hit?.closest('[data-session-id]') === button;
    })()`;
    const sendInput = (type, p, extra = {}) => {
      const event = { type, ...p, ...extra };
      if (type.startsWith('mouse') && Number.isFinite(event.x) && Number.isFinite(event.y)) lastSentMouse = { x: event.x, y: event.y, type };
      traceInput('sendInputEvent', { type, x: event.x, y: event.y, button: event.button, modifiers: event.modifiers });
      window.webContents.sendInputEvent(event);
    };
    const input = async (type, p, extra) => {
      sendInput(type, p, extra);
      await delay(40);
    };
    const left = { button: 'left', clickCount: 1 };
    const down = p => input('mouseDown', p, left);
    const up = p => input('mouseUp', p, left);
    const startDrag = p => {
      // Queue both native events in the same task, before waiting for feedback.
      sendInput('mouseDown', p, left);
      return input('mouseMove', { x: p.x + 12, y: p.y }, { button: 'left', modifiers: ['leftButtonDown'] });
    };
    const click = async id => { await wait(hitTargetExpression(id)); const p = await point(id); await input('mouseMove', p); await down(p); await up(p); };
    const opened = () => run('window.sessionGesturesFixture.opened');
    await wait(`Boolean(${selector('gamma')})`);
    await wait(`document.querySelector('.desktop-sidebar')?.inert === false`);
    await focusForInput('alpha hover, focus, and click');
    await delay(150);
    const alpha = await point('alpha');
    await input('mouseMove', { x: 600, y: 600 });
    await input('mouseMove', alpha);
    const actionsVisibleExpression = id => `(() => {
      const row = ${selector(id)}.closest('.sidebar-tree-row');
      return ['Pin', 'Archive'].every(label => [...row.querySelectorAll('button')].some(button => {
        const name = button.getAttribute('aria-label') || button.title;
        const style = getComputedStyle(button);
        return name?.startsWith(label) && style.visibility !== 'hidden' && Number(style.opacity) > 0 && style.pointerEvents !== 'none';
      }));
    })()`;
    const actionsVisible = () => run(actionsVisibleExpression('alpha'));
    await wait(actionsVisibleExpression('alpha'));
    assert.equal(await actionsVisible(), true, 'hover exposes pin and archive');
    await input('mouseMove', { x: 600, y: 600 });
    await run(`${selector('alpha')}.focus()`);
    await wait(actionsVisibleExpression('alpha'));
    assert.equal(await actionsVisible(), true, 'keyboard focus exposes pin and archive');
    await click('alpha');
    assert.deepEqual(await opened(), ['alpha'], 'short click opens exactly once');
    await delay(200);
    const beta = await point('beta');
    await focusForInput('beta long press');
    await delay(80);
    await wait(hitTargetExpression('beta'));
    await input('mouseMove', beta);
    await delay(200);
    await down(beta);
    await delay(650);
    await wait(`Boolean(document.querySelector('[role="menu"][aria-label="Actions for beta"]'))`);
    await up(beta);
    assert.deepEqual(await opened(), ['alpha'], 'long press does not open the session');
    await focusForInput('dismiss beta action menu');
    await input('keyDown', {}, { keyCode: 'Escape' });
    await input('keyUp', {}, { keyCode: 'Escape' });
    await wait(`!document.querySelector('[role="menu"]')`);
    await focusForInput('gamma drag and click');
    await delay(80);
    await input('mouseMove', { x: 600, y: 600 });
    await up(beta);
    await wait(`!document.querySelector('[role="menu"]')`);
    const drag = async (sourceId, targetId, { sameGroup = true } = {}) => {
      await run(`${selector(sourceId)}.scrollIntoView({ block: 'center', inline: 'nearest' })`);
      await wait(hitTargetExpression(sourceId));
      await wait(hitTargetExpression(targetId));
      const source = await point(sourceId);
      const target = await point(targetId);
      await input('mouseMove', source);
      await wait(hitTargetExpression(sourceId));
      await startDrag(source);
      await wait(`${selector(sourceId)}.closest('.sidebar-tree-row')?.dataset.dragging === 'true'`);
      // The sensor accepts destination moves only after activation finishes.
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await run('Boolean(document.querySelector(\'[role="menu"]\'))'), false,
        `dragging ${sourceId} must not open the long-press menu`);
      await wait(hitTargetExpression(targetId));
      await input('mouseMove', target, { button: 'left', modifiers: ['leftButtonDown'] });
      if (!sameGroup) {
        await up(target);
        await wait('!document.querySelector(\'.sidebar-tree-row[data-dragging="true"]\')');
        return;
      }
      // The dragged item starts as a drop target. Wait for its preview to cross the destination.
      await wait(`(() => {
        const preview = document.querySelector('.sidebar-tree-row[data-drag-target="true"] [data-session-id="${sourceId}"]');
        return preview && preview.getBoundingClientRect().top ${source.y > target.y ? '<' : '>'} ${selector(targetId)}.getBoundingClientRect().top;
      })()`);
      const dropIndicators = await run(`Array.from(document.querySelectorAll('.sidebar-tree-row[data-drag-target="true"] [data-session-id]')).map(button => button.dataset.sessionId)`);
      assert.deepEqual(dropIndicators, [sourceId], 'the sortable placeholder marks the dragged item at its preview position');
      await up(target);
    };
    await drag('gamma', 'alpha');
    await wait('window.sessionGesturesFixture.touched.length === 1');
    assert.deepEqual(await run('window.sessionGesturesFixture.touched[0]'), ['/fixture', 'gamma', { scope: 'current', transcriptPath: '/fixture/gamma.jsonl' }], 'updated-sort drag touches the dragged session');
    await wait('window.sessionGesturesFixture.preferences.length === 1');
    const preferences = await run('window.sessionGesturesFixture.preferences[0]');
    assert.equal(preferences.chatSort, 'manual', 'drag automatically selects manual sorting');
    assert.deepEqual(preferences.manualSessionOrder['/fixture'], ['gamma', 'alpha', 'beta']);
    const projectOrder = () => run(`[...document.querySelectorAll('[data-session-project-path="/fixture"]')].map(button => button.dataset.sessionId)`);
    assert.deepEqual(await projectOrder(), ['gamma', 'alpha', 'beta'], 'DOM follows saved order');
    await wait(`window.sessionGesturesFixture.sessions.find(session => session.uuid === 'gamma')?.modified_rfc3339 === '2026-09-23T00:00:00Z'`);
    assert.equal(await run(`window.sessionGesturesFixture.sessions.find(session => session.uuid === 'gamma').modified_rfc3339`), '2026-09-23T00:00:00Z', 'drag updates session timestamp');
    assert.deepEqual(await opened(), ['alpha'], 'drag does not open a session');
    await click('gamma');
    assert.deepEqual(await opened(), ['alpha', 'gamma'], 'click works immediately after drag');
    const currentGamma = await point('gamma');
    await startDrag(currentGamma);
    await up({ x: currentGamma.x + 12, y: currentGamma.y });
    assert.equal(await run('window.sessionGesturesFixture.preferences.length'), 1, 'same-row drag does not persist an order');
    await click('gamma');
    assert.deepEqual(await opened(), ['alpha', 'gamma', 'gamma']);
    await focusForInput('pinned session long press');
    const pinned = await point('pinned');
    await input('mouseMove', pinned);
    await down(pinned);
    await delay(650);
    await wait(`Boolean(document.querySelector('[role="menu"][aria-label="Actions for pinned"]'))`);
    await up(pinned);
    assert.deepEqual(await opened(), ['alpha', 'gamma', 'gamma'], 'pinned session hold does not navigate');
    await focusForInput('dismiss pinned action menu');
    await input('keyDown', {}, { keyCode: 'Escape' });
    await input('keyUp', {}, { keyCode: 'Escape' });
    await wait(`!document.querySelector('[role="menu"]')`);
    // Cancellation has no mouse sendInputEvent equivalent. Deliver it to the actual
    // captured pointer after a native mouse down, then release outside the row.
    await focusForInput('cancel gamma pointer gesture');
    // Observe capture after React handles pointerdown, without a renderer
    // round trip between the native press and its activation movement.
    await run(`document.addEventListener('pointerdown', event => {
      window.fixturePointerId = event.pointerId;
      window.fixtureCaptured = event.isTrusted && ${selector('gamma')}.hasPointerCapture(event.pointerId);
    }, { once: true })`);
    const cancelPoint = await point('gamma');
    await input('mouseMove', cancelPoint);
    await startDrag(cancelPoint);
    assert.equal(await run('window.fixtureCaptured'), true, 'native pointer down captures the actual pointer');
    await run(`${selector('gamma')}.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: window.fixturePointerId }))`);
    await input('mouseMove', { x: 600, y: 600 }, { button: 'left', modifiers: ['leftButtonDown'] });
    await up({ x: 600, y: 600 });
    await delay(650);
    assert.equal(await run(`Boolean(document.querySelector('[data-dragging="true"], [role="menu"]'))`), false, 'cancel clears drag and hold');
    assert.equal(await run('window.sessionGesturesFixture.preferences.length'), 1, 'cancel does not save order');
    const opensBeforeClick = (await opened()).length;
    await focusForInput('click after cancellation');
    await click('gamma');
    assert.equal((await opened()).length, opensBeforeClick + 1, 'new click works after cancellation');
    await focusForInput('drag a global chat down across workspaces');
    const chatOrder = () => run(`[...document.querySelectorAll('[data-session-id^="chat-"]')].map(button => button.dataset.sessionId)`);
    assert.deepEqual(await chatOrder(), ['chat-new', 'chat-middle', 'chat-old'], 'project drag leaves Chats in update order');
    const beforeChatDrag = await opened();
    await drag('chat-middle', 'chat-old');
    await wait('window.sessionGesturesFixture.preferences.length === 2');
    await wait(`window.sessionGesturesFixture.sessions.find(session => session.uuid === 'chat-middle')?.modified_rfc3339 === '2026-09-23T00:00:00Z'`);
    const afterChatDrag = await run('window.sessionGesturesFixture.preferences[1]');
    assert.equal(afterChatDrag.chatSort, 'manual');
    assert.deepEqual(afterChatDrag.manualSessionOrder, {
      '/fixture': ['gamma', 'alpha', 'beta'],
      'global:code': ['chat-new', 'chat-old', 'chat-middle'],
    });
    assert.deepEqual(await run('window.sessionGesturesFixture.touched[1]'), [
      '/other-workspace', 'chat-middle', { scope: 'current', transcriptPath: '/other-workspace/chat-middle.jsonl' },
    ], 'Chat drag touches the actual workspace and transcript');
    assert.deepEqual(await chatOrder(), ['chat-new', 'chat-old', 'chat-middle'], 'touched chat stays at its drop position');
    assert.deepEqual(await projectOrder(), ['gamma', 'alpha', 'beta'], 'Chat drag leaves the project order alone');
    assert.deepEqual(await opened(), beforeChatDrag, 'Chat drag never opens a session');
    await drag('chat-middle', 'gamma', { sameGroup: false });
    assert.equal(await run('window.sessionGesturesFixture.preferences.length'), 2, 'dropping on a different group does not reorder');
    assert.equal(await run('window.sessionGesturesFixture.touched.length'), 2, 'a rejected drop does not update activity');
    assert.deepEqual(await opened(), beforeChatDrag);
    await run('window.sessionGesturesFixture.setLoading(true)');
    await delay(40);
    assert.equal(await run('document.querySelector(".desktop-sidebar").inert'), false);
    assert.equal(await run('document.querySelector(".desktop-nav-rail").inert'), false);
    const beforeLoadingClick = (await opened()).length;
    await click('beta');
    assert.equal((await opened()).length, beforeLoadingClick + 1, 'native clicks can open another session while loading');
    process.stdout.write(`${JSON.stringify({ passed: true, loadingNavigation: true })}\n`);
  } finally { window.destroy(); app.quit(); }
}
main().catch(error => { process.stderr.write(`${error.stack ?? error}\n`); app.exit(1); });
