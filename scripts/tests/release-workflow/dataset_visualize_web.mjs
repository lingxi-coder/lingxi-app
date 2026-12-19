import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DATA_PROTOCOL_VERSION } from '../../../apps/firebase/src/dataset-resource.mjs';

const [accountsPath, authorshipPath, destination, requested] = process.argv.slice(2);
const samples = requested ? Number(requested) : 1;
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 200);
assert.equal(statSync(accountsPath).mode & 0o077, 0);
const roster = JSON.parse(readFileSync(accountsPath, 'utf8'));
assert.equal(roster.project, 'lxi-data-https-stg-261119-e3d7');
const artifacts = JSON.parse(readFileSync(authorshipPath, 'utf8'));
const origin = 'https://lx-release-qa-47a8573.web.app';
const require = createRequire(import.meta.url);
const { chromium, webkit } = require(process.env.LINGXI_QA_PLAYWRIGHT_MODULE ?? 'playwright');
const chrome = process.env.LINGXI_QA_CHROME;
const browsers = await Promise.all([
  chromium.launch({ headless: true, ...(chrome ? { executablePath: chrome } : {}) }),
  webkit.launch({ headless: true }),
]);
const results = { channelToPeer: [], peerToChannel: [] };
const timeline = [];
const cursors = new Map();
const tokens = new Map();

async function roleToken(role) {
  if (!tokens.has(role)) {
    const { email, password } = roster.accounts[role];
    const login = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + roster.apiKey, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    assert.ok(login.ok, 'Stage authentication failed');
    const user = await login.json();
    assert.equal(user.localId, roster.accounts[role].uid);
    tokens.set(role, user.idToken);
  }
  return tokens.get(role);
}

async function commitEvent(reference) {
  const ownerToken = await roleToken('owner');
  const { dataset, record, revision } = reference;
  const shard = createHash('sha256').update(JSON.stringify(record)).digest()[0] % 16;
  const key = dataset + '/' + record;
  for (let page = 0; page < 15; page++) {
    const after = cursors.get(key);
    const response = await fetch(origin + '/v1/teams/datasets', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ownerToken },
      body: JSON.stringify({ protocol: DATA_PROTOCOL_VERSION, dataset, command: { action: 'events', shard, after, limit: 50 } }),
    });
    assert.ok(response.ok, 'Stage event read failed');
    const result = await response.json();
    const event = result.events.find(item => item.reference.record === record && item.reference.revision === revision);
    cursors.set(key, result.cursor);
    if (event) return event;
    if (!result.hasMore) break;
  }
  throw new Error('No commit timestamp for the rendered revision');
}

function requestBody(request) {
  return request.url() === origin + '/v1/teams/visualizations' && request.method() === 'POST'
    ? request.postDataJSON() : null;
}

async function setup(browser, role, slot) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  const artifact = artifacts[slot];
  const transport = [];
  page.on('pageerror', error => transport.push({ pageError: error.name }));
  page.on('requestfailed', request => {
    const body = requestBody(request);
    if (body?.message === artifact.card.message) {
      transport.push({ action: body.action, request: body.request?.action, failed: request.failure()?.errorText });
    }
  });
  page.on('response', response => {
    const body = requestBody(response.request());
    if (body?.message !== artifact.card.message) return;
    const item = { action: body.action, request: body.request?.action, status: response.status() };
    if (transport.length < 100) transport.push(item);
    if (!response.ok()) void response.json().then(value => { item.error = value?.error?.code; }, () => {});
  });
  const url = new URL(slot === 'peer' ? '/friends' : '/teams', origin);
  url.searchParams.set('chat', slot === 'peer' ? roster.accounts.owner.uid : artifact.card.conversationId);
  if (slot !== 'peer') url.searchParams.set('team', artifact.card.teamId);
  const account = roster.accounts[role];
  assert.ok(account.email.endsWith('@example.test'));
  await page.goto(url.href);
  const form = page.locator('form.login-form');
  await form.locator('input[type=email]').fill(account.email);
  await form.locator('input[type=password]').fill(account.password);
  await form.getByRole('button').click();
  assert.match(artifact.card.message, /^viz_[A-Za-z0-9_-]{43}$/u);
  const card = page.locator('[data-message-id="' + artifact.card.message + '"]').locator('.tw-visualization');
  await card.scrollIntoViewIfNeeded();
  const frame = card.frameLocator('iframe.tw-visualization-frame');
  const canvas = frame.locator('canvas').first();
  const ready = () => slot === 'bot' ? frame.locator('select').first().waitFor() : canvas.waitFor();
  try {
    const retry = card.getByRole('button', { name: /retry|重试/iu });
    let opened = false;
    await Promise.race([
      ready(),
      retry.waitFor({ state: 'visible' }).then(async () => {
        if (opened) return;
        console.log(JSON.stringify({ scope: slot, coldOpenRetried: true, transport }));
        await retry.click();
        await ready();
      }),
    ]);
    opened = true;
    await frame.locator('select').first().waitFor();
  } catch (error) {
    console.log(JSON.stringify({ scope: slot, card: await card.innerText().catch(() => 'not visible'),
      frames: await card.locator('iframe').count(), url: page.url(), transport }));
    await page.screenshot({ path: join(destination, slot + '-render-failure.png') });
    throw error;
  }
  return { page, card, frame, canvas, artifact };
}

function patchResponse(page, artifact) {
  return page.waitForResponse(response => {
    const request = requestBody(response.request());
    return request?.message === artifact.card.message && request?.action === 'data' && request.request?.action === 'patch';
  }).then(response => ({ response, acknowledgedAt: Date.now() }));
}

async function draw(view, record, index) {
  await view.frame.locator('select').first().selectOption(record);
  const bounds = await view.canvas.boundingBox();
  assert.ok(bounds && bounds.width > 60 && bounds.height > 40);
  const x = bounds.x + bounds.width * (0.2 + 0.02 * (index % 15));
  const y = bounds.y + bounds.height * (0.18 + 0.03 * Math.floor((index % 150) / 15));
  await view.page.mouse.move(x, y);
  await view.page.mouse.down();
  await view.page.mouse.move(x + bounds.width * 0.35, y + bounds.height * 0.3, { steps: 8 });
  await view.page.mouse.up();
  await view.frame.getByRole('button', { name: /save drawing|保存/iu }).first().click();
  return view.card.getByRole('dialog', { name: /confirm data changes|确认数据更改/iu });
}

async function paintedAt(view, before, stroke) {
  const painted = await view.canvas.evaluate((canvas, { before, points }) => new Promise(resolve => {
    const end = Date.now() + 10000;
    const context = canvas.getContext('2d');
    function tick() {
      const changed = canvas.toDataURL() !== before;
      const onCanvas = points.some(([x, y]) => {
        if (x < 2 || y < 2 || x >= canvas.width - 2 || y >= canvas.height - 2) return false;
        const data = context.getImageData(x - 2, y - 2, 5, 5).data;
        return data.some((value, i) => i % 4 === 3 && value > 0);
      });
      if (changed && onCanvas) resolve(Date.now());
      else if (Date.now() >= end) resolve(0);
      else requestAnimationFrame(tick);
    }
    tick();
  }), { before, points: stroke });
  assert.ok(painted > 0, 'The receiving canvas must paint the exact committed stroke');
  return painted;
}

async function observeNative() {
  const record = process.env.LINGXI_QA_NATIVE_RECORD;
  const revision = Number(process.env.LINGXI_QA_NATIVE_REVISION);
  assert.ok(record && Number.isSafeInteger(revision) && revision >= 1);
  const view = await setup(browsers[1], 'editor', 'peer');
  const before = await view.canvas.evaluate(canvas => canvas.toDataURL());
  let row;
  const snapshot = view.page.waitForResponse(async response => {
    const body = requestBody(response.request());
    if (!response.ok() || body?.message !== view.artifact.card.message || body.request?.action !== 'changes') return false;
    const value = await response.json();
    row = value.data?.records?.find(item => item.reference.record === record && item.reference.revision > revision);
    return !!row;
  }, { timeout: 120_000 });
  await view.page.screenshot({ path: join(destination, 'web-receiver-before.png') });
  console.log(JSON.stringify({ nativeReceiverReady: true, record, revision }));
  await snapshot;
  const stroke = JSON.parse(row.value.stroke);
  assert.ok(stroke.length >= 2);
  const painted = await paintedAt(view, before, stroke);
  const event = await commitEvent(row.reference);
  await view.page.screenshot({ path: join(destination, 'web-receiver-after.png') });
  const proof = { reference: row.reference, points: stroke.length, event: event.id,
    committedAt: event.committedAt, renderedAt: new Date(painted).toISOString(),
    elapsedMs: painted - Date.parse(event.committedAt) };
  assert.ok(Number.isFinite(proof.elapsedMs) && proof.elapsedMs >= 0);
  writeFileSync(join(destination, 'iphone-to-web-latency.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
}

async function writeForNative() {
  const view = await setup(browsers[1], 'editor', 'peer');
  const record = 'line_b';
  const index = Number(process.env.LINGXI_QA_NATIVE_PATTERN ?? 27);
  const dialog = await draw(view, record, index);
  const started = Date.now();
  console.log(JSON.stringify({ nativeWriterReady: true, record }));
  while (!existsSync(join(destination, 'writer-go'))) {
    assert.ok(Date.now() - started < 120_000, 'Timed out waiting for native screenshot capture');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const pending = patchResponse(view.page, view.artifact);
  await dialog.getByRole('button', { name: /apply changes|提交更改/iu }).click();
  const { response, acknowledgedAt } = await pending;
  assert.ok(response.ok(), 'Stage rejected the browser write');
  const { reference } = await response.json();
  const event = await commitEvent(reference);
  const stroke = JSON.parse(requestBody(response.request()).request.changes.stroke);
  const proof = { reference, stroke, committedAt: event.committedAt, acknowledgedAt };
  writeFileSync(join(destination, 'web-to-iphone-write.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
}

async function sync(write, read, record, index) {
  const before = await read.canvas.evaluate(canvas => canvas.toDataURL());
  const dialog = await draw(write, record, index);
  const sent = write.page.waitForRequest(request => {
    const body = requestBody(request);
    return body?.message === write.artifact.card.message && body.request?.action === 'patch';
  }).then(requestBody);
  const snapshot = read.page.waitForResponse(async response => {
    const body = requestBody(response.request());
    if (!response.ok() || body?.message !== read.artifact.card.message || body.request?.action !== 'changes'
        || body.request.wait !== true) return false;
    const data = await response.json();
    const expected = (await sent).request.changes.stroke;
    return data.data?.records?.some(row => row.reference.record === record && row.value.stroke === expected);
  });
  const visible = snapshot.then(async () => {
    const stroke = JSON.parse((await sent).request.changes.stroke);
    assert.ok(Array.isArray(stroke) && stroke.length >= 2);
    return paintedAt(read, before, stroke);
  });
  const application = patchResponse(write.page, write.artifact);
  await dialog.getByRole('button', { name: /apply changes|提交更改/iu }).click();
  const [received, committed] = await Promise.all([visible, application]);
  assert.ok(committed.response.ok(), 'The authorized write was refused');
  const { reference } = await committed.response.json();
  const event = await commitEvent(reference);
  const latency = received - Date.parse(event.committedAt);
  assert.ok(Number.isFinite(latency) && latency >= 0, 'The Stage commit and browser render clocks must agree');
  timeline.push({ operation: (await sent).operation, reference, event: event.id, committedAt: event.committedAt,
    renderedAt: new Date(received).toISOString(), receiptToRenderMs: received - committed.acknowledgedAt });
  return latency;
}
async function measureOpenCards() {
  const [channel, peer] = await Promise.all([setup(browsers[0], 'owner', 'channel'), setup(browsers[1], 'editor', 'peer')]);
  const directions = [
    { name: 'channelToPeer', write: channel, read: peer, record: 'line_a', role: 'owner', x: 35, y: 27 },
    { name: 'peerToChannel', write: peer, read: channel, record: 'line_b', role: 'editor', x: 216, y: 86 },
  ];

  async function send(flow, request, operation) {
    const token = await roleToken(flow.role);
    const response = await fetch(origin + '/v1/teams/visualizations', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action: 'data', ...flow.write.artifact.card, generation: 1, alias: 'activity', request, operation }),
    });
    return { response, value: await response.json(), acknowledgedAt: Date.now() };
  }

  async function sample(flow, index) {
    const x = flow.x + (index % 19) * 1.7;
    const y = flow.y + (index % 40) * .9;
    const points = [[x, y], [x + 25, y + 7], [x + 55, y + 19], [x + 88, y + 22]];
    const stroke = JSON.stringify(points);
    const before = await flow.read.canvas.evaluate(canvas => canvas.toDataURL());
    const observed = flow.read.page.waitForResponse(async response => {
      const body = requestBody(response.request());
      if (!response.ok() || body?.message !== flow.read.artifact.card.message || body.request?.action !== 'changes') return false;
      const snapshot = await response.json();
      return snapshot.data?.records?.some(row => row.reference.record === flow.record && row.value.stroke === stroke);
    }, { timeout: 8_000 }).then(() => paintedAt(flow.read, before, points)).catch(() => undefined);
    const operation = randomUUID();
    const request = { action: 'patch', record: flow.record, partition: flow.partition, expectedRevision: flow.reference.revision,
      schemaVersion: flow.reference.schemaVersion, changes: { stroke } };
    let written = await send(flow, request, operation);
    if (written.response.status === 503) written = await send(flow, request, operation);
    assert.ok(written.response.ok, flow.name + ' authorized write failed');
    flow.reference = written.value.reference;
    const [event, rendered] = await Promise.all([commitEvent(flow.reference), observed]);
    const elapsed = rendered === undefined ? null : rendered - Date.parse(event.committedAt);
    if (elapsed !== null) assert.ok(elapsed >= 0);
    results[flow.name].push(elapsed);
    timeline.push({ direction: flow.name, reference: flow.reference, operation, committedAt: event.committedAt,
      renderedAt: rendered === undefined ? null : new Date(rendered).toISOString(), elapsedMs: elapsed });
  }

  for (const flow of directions) {
    const initial = await send(flow, { action: 'read', record: flow.record });
    assert.ok(initial.response.ok && initial.value.access === 'edit');
    [{ reference: flow.reference, partition: flow.partition }] = initial.value.data.records;
  }
  for (let index = 0; index < samples; index++) {
    await Promise.all(directions.map(flow => sample(flow, index)));
    writeFileSync(join(destination, 'browser-samples.json'), JSON.stringify({ raw: results, timeline }));
    console.log(JSON.stringify({ sample: index + 1, channelToPeer: results.channelToPeer.at(-1), peerToChannel: results.peerToChannel.at(-1) }));
  }
  const summary = Object.fromEntries(Object.entries(results).map(([direction, values]) => {
    const ordered = values.map(sample => sample ?? Infinity).sort((a, b) => a - b);
    return [direction, { count: values.length, missed: values.filter(sample => sample === null).length,
      p50Ms: ordered[Math.ceil(ordered.length * .50) - 1], p95Ms: ordered[Math.ceil(ordered.length * .95) - 1],
      p99Ms: ordered[Math.ceil(ordered.length * .99) - 1] }];
  }));
  writeFileSync(join(destination, 'browser-latency.json'), JSON.stringify({ summary, raw: results, timeline }, null, 2));
  console.log(JSON.stringify(summary));
}

try {
  if (process.env.LINGXI_VISUALIZE_UI_MODE === 'native-receiver') {
    await observeNative();
  } else if (process.env.LINGXI_VISUALIZE_UI_MODE === 'native-writer') {
    await writeForNative();
  } else if (process.env.LINGXI_VISUALIZE_UI_MODE === 'open-card-latency') {
    await measureOpenCards();
  } else if (process.env.LINGXI_VISUALIZE_UI_MODE === 'review') {
    await runReview(await setup(browsers[0], 'editor', 'bot'));
  } else {
    await runCanvas();
  }
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}

async function runCanvas() {
  const sameChannel = process.env.LINGXI_VISUALIZE_UI_MODE === 'same-channel';
  const [channel, peer] = await Promise.all([
    setup(browsers[0], 'owner', 'channel'),
    setup(browsers[1], 'editor', sameChannel ? 'channel' : 'peer'),
  ]);
  if (process.env.LINGXI_VISUALIZE_UI_MODE === 'inspect') {
    for (const [slot, view] of Object.entries({ channel, peer })) {
      assert.ok(await view.canvas.isVisible());
      await view.page.screenshot({ path: join(destination, slot + '-release-render.png') });
      console.log(JSON.stringify({ scope: slot, artifact: view.artifact.sha256, browserCanvasVisible: true }));
    }
  } else await runWrites(channel, peer, sameChannel);
}

async function runReview(view) {
  const note = 'Review confirmed in Web Release ' + Date.now();
  const selected = view.frame.locator('select').first();
  await selected.selectOption('line_c');
  await view.frame.locator('input[type=text],textarea').first().fill(note);
  const save = view.frame.getByRole('button', { name: /^(save(?: note)?|保存)$/iu });
  let writes = 0;
  view.page.on('request', request => {
    const payload = requestBody(request);
    if (payload?.message === view.artifact.card.message && payload.request?.action === 'patch') writes += 1;
  });
  const confirm = view.card.getByRole('dialog', { name: /confirm data changes|确认数据更改/iu });
  await save.click();
  await confirm.getByRole('button', { name: /cancel|取消/iu }).click();
  await confirm.waitFor({ state: 'hidden' });
  assert.equal(writes, 0);
  await save.click();
  const receipt = patchResponse(view.page, view.artifact);
  await confirm.getByRole('button', { name: /apply changes|提交更改/iu }).click();
  const { response } = await receipt;
  assert.ok(response.ok());
  assert.equal(writes, 1);
  assert.deepEqual(requestBody(response.request()).request.changes, { note });
  await view.frame.getByText(note, { exact: false }).last().waitFor();
  await view.page.reload();
  await view.card.scrollIntoViewIfNeeded();
  await view.frame.getByText(note, { exact: false }).last().waitFor();
  await view.page.screenshot({ path: join(destination, 'bot-dm-review-release.png') });
  writeFileSync(join(destination, 'bot-dm-ui-receipt.json'), JSON.stringify({ confirmed: true, persistedAfterReload: true,
    cancellationsSent: 0, note }));
  console.log(JSON.stringify({ confirmed: true, persistedAfterReload: true, cancellationsSent: 0 }));
}

async function runWrites(channel, peer, sameChannel) {
  let cancellationsSent = 0;
  channel.page.on('request', request => {
    const body = requestBody(request);
    if (body?.message === channel.artifact.card.message && body.request?.action === 'patch') cancellationsSent += 1;
  });
  const cancel = await draw(channel, 'line_a', 0);
  await cancel.getByRole('button', { name: /cancel|取消/iu }).click();
  await cancel.waitFor({ state: 'hidden' });
  assert.equal(cancellationsSent, 0);
  for (let index = 0; index < samples; index++) {
    results.channelToPeer.push(await sync(channel, peer, 'line_a', index + 1));
    results.peerToChannel.push(await sync(peer, channel, 'line_b', index + 16));
    console.log(JSON.stringify({ sample: index + 1, channelToPeer: results.channelToPeer.at(-1), peerToChannel: results.peerToChannel.at(-1) }));
    writeFileSync(join(destination, 'browser-samples.json'), JSON.stringify({ raw: results, timeline }));
  }
  const dialogs = await Promise.all([draw(channel, 'line_a', 4), draw(peer, 'line_b', 9)]);
  const receipts = [patchResponse(channel.page, channel.artifact), patchResponse(peer.page, peer.artifact)];
  await Promise.all(dialogs.map(dialog => dialog.getByRole('button', { name: /apply changes|提交更改/iu }).click()));
  const simultaneous = (await Promise.all(receipts)).map(({ response }) => {
    assert.ok(response.ok());
    const { record, changes } = requestBody(response.request()).request;
    assert.ok(JSON.parse(changes.stroke).length >= 2);
    return { record, stroke: changes.stroke };
  });
  assert.deepEqual(simultaneous.map(item => item.record), ['line_a', 'line_b']);
  await channel.page.screenshot({ path: join(destination, 'channel-chromium.png') });
  await peer.page.screenshot({ path: join(destination, sameChannel ? 'channel-webkit.png' : 'peer-dm-webkit.png') });
  const summarize = data => {
    const sorted = [...data].sort((a, b) => a - b);
    return { count: sorted.length, medianMs: sorted[Math.ceil(sorted.length * 0.5) - 1],
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1], p99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1],
      maxMs: sorted.at(-1) };
  };
  const result = { scope: sameChannel ? 'same-channel' : 'channel-and-peer-dm', simultaneous, raw: results, timeline, channelToPeer: summarize(results.channelToPeer), peerToChannel: summarize(results.peerToChannel) };
  writeFileSync(join(destination, 'browser-latency.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
}
