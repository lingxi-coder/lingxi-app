import assert from 'node:assert/strict';

/** Validate the model's original HTML in the shipped sandbox before publishing it. */
export async function checkVisualizeSample(browser, surface, html, shape) {
  const page = await browser.newPage({ viewport: { width: 850, height: 600 } });
  page.setDefaultTimeout(5000);
  const row = (record, value) => ({ reference: { record, revision: 1 }, value });
  const records = ['line_a', 'line_b', 'line_c'].map(record => row(record, { stroke: '', note: '' }));
  try {
    const harness = 'http://visualize-fixture.test/';
    await page.route(harness, route => route.fulfill({ contentType: 'text/html', body:
      '<iframe id="sample" sandbox="allow-scripts" style="width:640px;height:420px;border:0"></iframe>' }));
    await page.goto(harness);
    await page.evaluate(({ surface, html, records }) => {
      const frame = document.querySelector('#sample');
      const state = globalThis.fixture = { requests: [], errors: [] };
      window.addEventListener('message', event => {
        if (event.source !== frame.contentWindow || event.data?.type !== 'teamVisualizationReady') return;
        const { port1, port2 } = new MessageChannel();
        const send = packet => port1.postMessage(packet);
        state.send = send;
        port1.onmessage = ({ data: packet }) => {
          if (packet.type === 'error') state.errors.push(packet.code);
          if (packet.type !== 'request') return;
          const { action, id, alias, subscription, changes } = packet;
          state.requests.push({ action, alias, changes });
          if (action === 'watch') state.subscription = subscription;
          send({ type: 'result', value: { id, value: action === 'patch' ? { ok: true } : { records } } });
        };
        frame.contentWindow.postMessage({ type: 'connectTeamVisualization' }, '*', [port2]);
        send({ type: 'initialize', value: { aliases: ['activity'], bundle: { html, assets: {} },
          state: { version: 0, modelContent: null, privateContent: null },
          theme: { mode: 'light', tokens: {} }, locale: 'en', expanded: false } });
      });
      frame.srcdoc = surface;
    }, { surface, html, records });
    const report = page.frameLocator('#sample');
    await page.waitForFunction(() => globalThis.fixture.subscription > 0);
    const save = report.getByRole('button', { name: shape === 'canvas' ? /^save(?: drawing)?$/iu : /^save(?: note)?$/iu });
    await save.waitFor();
    await report.locator('select').first().selectOption('line_b');
    if (shape === 'canvas') {
      const canvas = report.locator('canvas');
      const bounds = await canvas.boundingBox();
      assert.ok(bounds);
      await page.mouse.move(bounds.x + 25, bounds.y + 23);
      await page.mouse.down();
      await page.mouse.move(bounds.x + 110, bounds.y + 67, { steps: 8 });
      await page.mouse.up();
      assert.equal(await page.evaluate(() => globalThis.fixture.requests.filter(request => request.action === 'patch').length),
        0, 'Drawing must wait for the Save button');
    } else {
      await report.locator('input[type=text],textarea').first().fill('New note from the editor');
    }
    await save.click();
    await page.waitForFunction(() => globalThis.fixture.requests.some(request => request.action === 'patch'));
    const { changes } = await page.evaluate(() => globalThis.fixture.requests.find(request => request.action === 'patch'));
    assert.equal(changes.record, 'line_b', 'Save must use the currently selected record');
    let peer;
    if (shape === 'canvas') {
      assert.deepEqual(Object.keys(changes.changes), ['stroke']);
      const points = JSON.parse(changes.changes.stroke);
      assert.ok(Array.isArray(points) && points.length >= 2 && points.every(
        point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)), 'The drawing needs finite coordinates');
      peer = { stroke: '[[307,91],[351,123],[360,139]]', note: '' };
    } else {
      assert.deepEqual(changes.changes, { note: 'New note from the editor' });
      peer = { note: 'Peer note from the Dataset', stroke: '' };
    }
    await page.evaluate(record => {
      const { send, subscription } = globalThis.fixture;
      send({ type: 'data', value: { alias: 'activity', subscription, value: { records: [record] } } });
    }, row('line_c', peer));
    if (shape === 'canvas') {
      const canvas = report.locator('canvas');
      const painted = await canvas.evaluate(canvas => new Promise(resolve => {
        const deadline = Date.now() + 3000;
        function observe() {
          const pixels = canvas.getContext('2d').getImageData(335, 109, 30, 30).data;
          if (pixels.some((value, i) => i % 4 === 3 && value > 0)) resolve(true);
          else if (Date.now() >= deadline) resolve(false);
          else requestAnimationFrame(observe);
        }
        observe();
      }));
      assert.equal(painted, true, 'A peer stroke with numeric coordinates must be drawn on the canvas after the watch callback');
    } else {
      await report.getByText(/Peer note from the Dataset/u).waitFor();
    }
    assert.deepEqual(await page.evaluate(() => globalThis.fixture.errors), []);
  } finally {
    await page.close();
  }
}
