import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { resolveObjectURL } from 'node:buffer';
import { loadCardWorker } from './worker-loader.js';

test('a WebView can fetch the worker asynchronously before its first message or error', async () => {
  for (const type of ['message', 'error']) {
    const worker = loadCardWorker('postMessage(42)', class extends EventTarget {
      constructor(url) { super(); this.url = url; }
    });
    await tick();
    assert.equal(await resolveObjectURL(worker.url).text(), 'postMessage(42)');
    worker.dispatchEvent(new Event(type));
    assert.equal(resolveObjectURL(worker.url), undefined);
  }
  let failed;
  assert.throws(() => loadCardWorker('', class {
    constructor(url) { failed = url; throw new Error('cannot start'); }
  }), /cannot start/);
  assert.equal(resolveObjectURL(failed), undefined);
});

const script = (await build({ absWorkingDir: import.meta.dirname, entryPoints: ['guest.js'],
  bundle: true, write: false, platform: 'browser', format: 'iife' })).outputFiles[0].text;
function mount(html = '<div id="root"></div>', scripts = {}) {
  const requests = [];
  let loads = 0;
  const env = { atob, btoa, __lingxiD3() { loads++; return '({sum: numbers => numbers.reduce((a, b) => a + b)})'; },
    __lingxiEmit: value => Buffer.byteLength(value) <= 131_072 && requests.push(JSON.parse(value)),
    __lingxiSchedule() {}, __lingxiCancel() {} };
  vm.runInNewContext(script, env);
  const surface = env.__lingxiSurface;
  surface.initialize({ aliases: ['stock'], scripts, html, theme: { mode: 'light' },
    state: { version: 1, modelContent: null, privateContent: null } });
  surface.start();
  const { lingxi: api } = env;
  return { env, surface, requests, api, loads: () => loads };
}

test('D3 is lazy, shared and available through computed names in attachment scripts', () => {
  assert.equal(mount().loads(), 0);
  const { env, loads } = mount('<script src="chart.js"></script>', {
    'chart.js': "globalThis.total = window['d' + 3].sum([1,2]) + d3.sum([4]);",
  });
  assert.equal(env.total, 7);
  assert.equal(loads(), 1);
});

test('one radio scan per frame respects owner, order, explicit user choice and unnamed inputs', () => {
  const radio = '<input type="radio" name="r" checked>';
  const { env, surface } = mount('<form id="a">' + radio.repeat(80) + '</form><form>' + radio + '</form>' +
    '<input type="radio" checked name="r" form="a"><input type="radio" checked>');
  const doc = env.document;
  const query = doc.querySelectorAll.bind(doc);
  let scans = 0;
  doc.querySelectorAll = selector => { if (selector === 'input') scans++; return query(selector); };
  const tree = surface.snapshot();
  assert.equal(scans, 1);
  assert.ok(tree[0].children.every(node => node.checked === false));
  assert.ok(tree[1].children[0].checked && tree[2].checked && tree[3].checked);
  doc.querySelector('input').checked = true;
  const selected = surface.snapshot();
  assert.ok(selected[0].children[0].checked && !selected[2].checked);
});

test('viewer saves run one at a time, merge pending fields and only notify the final choice', async () => {
  const { requests, api, surface } = mount();
  const seen = [];
  api.onState(state => seen.push(state.version));
  const calls = [api.saveState({ privateContent: 1 }), api.saveState({ privateContent: 2 }), api.saveState({ modelContent: 3 })];
  assert.equal(requests.length, 1);
  surface.result({ id: requests[0].id, value: { ...requests[0].state, version: 2 } });
  await tick();
  assert.equal(requests[1].expected, 2);
  assert.deepEqual(requests[1].state, { privateContent: 2, modelContent: 3 });
  surface.result({ id: requests[1].id, value: { ...requests[1].state, version: 3 } });
  await Promise.all(calls);
  assert.deepEqual(seen, [3]);
});

test('a stale writer loads the winner, rejects without replay and can save again', async () => {
  const { requests, api, surface } = mount();
  const first = api.saveState({ privateContent: 1 });
  surface.result({ id: requests[0].id, error: 'DATA_CONFLICT' });
  await tick();
  assert.equal(requests[1].action, 'viewerState');
  surface.result({ id: requests[1].id, value: { version: 8, modelContent: 5, privateContent: 3 } });
  await assert.rejects(first, /DATA_CONFLICT/);
  assert.equal(api.state.privateContent, 3);
  assert.equal(requests.length, 2);
  const next = api.saveState({ privateContent: 2 });
  assert.equal(requests[2].expected, 8);
  assert.equal(requests[2].state.modelContent, 5);
  surface.result({ id: requests[2].id, value: { ...requests[2].state, version: 9 } });
  await next;
});

test('unwatch before the initial page retires its request and ignores late replies', async () => {
  const { requests, api, surface } = mount();
  const values = [];
  for (let n = 0; n < 24; n++) api.data.watch('stock', value => values.push(value))();
  const stop = api.data.watch('stock', value => values.push(value));
  const reads = requests.filter(r => r.action === 'watch');
  assert.equal(reads.length, 25);
  surface.result({ id: reads[0].id, value: 'old' });
  surface.result({ id: reads.at(-1).id, value: 'new' });
  await tick();
  assert.deepEqual(values, ['new']);
  stop();
});

test('serialization and size failures reject without consuming future request slots', async () => {
  const { requests, api, surface } = mount();
  const circular = {};
  circular.self = circular;
  for (let i = 0; i < 18; i++) {
    await assert.rejects(api.data.patch('stock', circular), /circular/i);
    await assert.rejects(api.data.patch('stock', { notes: '笔'.repeat(44000) }), /VISUALIZATION_TOO_LARGE/);
  }
  assert.equal(requests.length, 0);
  const read = api.data.read('stock');
  surface.result({ id: requests[0].id, value: 5 });
  assert.equal(await read, 5);
});

test('inert input skips frames while DOM, native properties and canvas changes invalidate', async () => {
  const { env, surface } = mount('<div id="root">A</div><input type="checkbox"><canvas></canvas>');
  const [root, input] = surface.snapshot();
  surface.event({ id: root.id, kind: 'pointermove' });
  assert.equal(surface.snapshot(), null);
  surface.event({ id: input.id, kind: 'change', checked: true });
  assert.equal(surface.snapshot()[1].checked, true);
  const el = env.document.getElementById('root');
  el.textContent = 'changed';
  await tick();
  assert.equal(surface.snapshot()[0].children[0].text, 'changed');
  el.style.color = 'red';
  assert.match(surface.snapshot()[0].attributes.style, /red/);
  env.document.querySelector('canvas').getContext('2d').fillRect(0, 0, 1, 2);
  assert.equal(surface.snapshot()[2].canvas.revision, 1);
  assert.equal(surface.snapshot(), null);
});

test('only acknowledged canvas commands are omitted and eviction forces a replay', () => {
  const { env, surface } = mount('<canvas></canvas><span></span>');
  const ctx = env.document.querySelector('canvas').getContext('2d');
  ctx.fillRect(0, 0, 10, 10);
  const [first] = surface.snapshot();
  assert.equal(first.canvas.commands.length, 1);
  surface.canvasAck({ revisions: [[first.id, first.canvas.revision]] });
  env.document.querySelector('span').textContent = 'new label';
  assert.equal(surface.snapshot()[0].canvas.commands, undefined);
  surface.canvasAck({ revisions: [], retry: true });
  assert.equal(surface.snapshot()[0].canvas.commands.length, 1);
  ctx.fillRect(10, 10, 5, 5);
  assert.equal(surface.snapshot()[0].canvas.commands.length, 2);
});

test('deferred watches start once, listeners are isolated and new listeners get one replay', async () => {
  const { api, requests, surface } = mount();
  const reads = Array.from({ length: 16 }, () => api.data.read('stock'));
  const pages = [];
  api.data.watch('stock', page => {
    if (page === 1) api.data.watch('stock', value => pages.push(value));
    else throw new Error('one listener failed');
  });
  for (const request of requests.slice()) surface.result({ id: request.id, value: 0 });
  await Promise.all(reads);
  const watches = requests.filter(r => r.action === 'watch');
  assert.equal(watches.length, 1);
  surface.result({ id: watches[0].id, value: 1 });
  await tick();
  surface.data({ alias: 'stock', subscription: watches[0].subscription, value: 2 });
  assert.deepEqual(pages, [1, 2]);
});

test('translated paths keep changing after 6500 clears without losing the live path', () => {
  const { env, surface } = mount('<canvas width="20" height="20"></canvas>');
  const ctx = env.document.querySelector('canvas').getContext('2d');
  for (let i = 1; i <= 6500; ++i) {
    if (i % 2) ctx.resetTransform();
    else ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, 20, 20);
    ctx.translate(1, 1);
    ctx.beginPath();
    ctx.moveTo(1, 1);
    ctx.lineTo(i % 20, 5);
    ctx.stroke();
    if (i % 500 === 0) {
      const { commands } = surface.snapshot()[0].canvas;
      assert.equal(commands.at(-1)[0], 'stroke');
      assert.equal(commands.at(-2)[1], i % 20);
      assert.ok(commands.length < 20);
    }
  }
  ctx.resetTransform();
  ctx.clearRect(0, 0, 20, 20);
  ctx.stroke();
  const ops = Array.from(surface.snapshot()[0].canvas.commands, op => op[0]);
  assert.deepEqual(ops.slice(-6), ['translate', 'beginPath', 'moveTo', 'lineTo', 'resetTransform', 'stroke']);
});

test('individual multi-select reads avoid scanning siblings and single-select retains defaults', () => {
  const { env } = mount('<select multiple>' + '<option selected>A</option><option>B</option>'.repeat(200)
    + '</select><select><option>A</option><option>B</option></select>');
  const [multi, single] = env.document.querySelectorAll('select');
  const items = Array.from(multi.options);
  Object.defineProperty(multi, 'options', { get() { throw new Error('unexpected scan'); } });
  assert.equal(items.filter(item => item.selected).length, 200);
  assert.ok(single.options[0].selected);
  assert.ok(!single.options[1].selected);
});

test('full clears compact transforms and deltas only follow an acknowledged base', () => {
  const { env, surface } = mount('<canvas width="20" height="20"></canvas>');
  const ctx = env.document.querySelector('canvas').getContext('2d');
  for (let i = 0; i < 6500; i++) {
    ctx.resetTransform();
    ctx.clearRect(0, 0, 20, 20);
    ctx.fillStyle = 'red';
    ctx.fillRect(0, 0, 10, 10);
  }
  const [first] = surface.snapshot();
  assert.ok(first.canvas.commands.length <= 4);
  assert.equal(first.canvas.commands.at(-1)[0], 'fillRect');
  surface.canvasAck({ revisions: [[first.id, first.canvas.revision]] });
  ctx.fillRect(1, 2, 3, 4);
  const [next] = surface.snapshot();
  assert.equal(next.canvas.base, first.canvas.revision);
  assert.equal(next.canvas.commands.length, 1);
  surface.canvasAck({ revisions: [[next.id, next.canvas.revision]] });
  ctx.clearRect(0, 0, 20, 20);
  assert.equal(surface.snapshot()[0].canvas.base, undefined);
});

test('QuickJS continues work without layout, defers hidden frames and only decodes referenced scripts', async () => {
  const opts = { absWorkingDir: import.meta.dirname, bundle: true, minify: true, write: false, platform: 'browser', format: 'iife' };
  const guest = (await build({ ...opts, entryPoints: ['guest.js'] })).outputFiles[0].text;
  const worker = (await build({ ...opts, entryPoints: ['worker.js'],
    define: { LINGXI_GUEST: JSON.stringify(guest), LINGXI_D3: '"undefined"' } })).outputFiles[0].text;
  const log = [], decoded = [];
  // Exercise job counts independently of host scheduling delays during WASM startup.
  const env = { console, setTimeout, clearTimeout, performance: { now: () => 0 }, crypto, TextEncoder, TextDecoder,
    atob: value => { decoded.push(value); return atob(value); }, btoa, postMessage: value => log.push(value), onmessage: null, close() {} };
  env.self = env;
  vm.runInNewContext(worker, env);
  const send = (type, value) => env.onmessage({ data: { type, value } });
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await send('visibility', { hidden: true });
  const src = btoa("(async()=>{for(let i=0;i<600;i++)await Promise.resolve();lingxi.data.watch('stock',()=>{});})()");
  await send('initialize', { html: '<p>ready</p><script src="app.js"></script>', scripts: { 'app.js': src, 'unused.js': btoa('void 0') },
    encodedScripts: true, css: '', aliases: ['stock'], theme: { mode: 'light' } });
  for (let i = 0; i < 100 && !log.length; i++) await delay(10);
  assert.equal(decoded.filter(value => value === src).length, 1);
  assert.ok(!decoded.includes(btoa('void 0')));
  assert.deepEqual(log.map(m => m.action), ['watch']);
  await send('visibility', { hidden: false });
  for (let i = 0; i < 100 && log.length < 2; i++) await delay(10);
  assert.deepEqual(log.map(m => m.type), ['request', 'frame']);
});

test('insert proposes a detached draft for the host and waits for the host result', async () => {
  const { requests, api, surface } = mount();
  assert.throws(() => api.data.insert('other', {}), /Unknown data binding/);
  const changes = { amount: 18 };
  const proposed = api.data.insert('stock', { changes, partition: 'default' });
  changes.amount = 90;
  const [{ id, ...message }] = requests;
  assert.deepEqual(message, { type: 'request', action: 'insert', alias: 'stock',
    changes: { changes: { amount: 18 }, partition: 'default' } });
  surface.result({ id, error: 'DATA_CANCELLED' });
  await assert.rejects(proposed, /DATA_CANCELLED/);
  assert.equal(requests.length, 1);
});

test('form asks the trusted host to edit a target and emits no automatic write', async () => {
  const { requests, surface, api } = mount();
  assert.throws(() => api.data.form('other', { partition: 'default' }), /Unknown data binding/);
  for (const options of [{ partition: 'default' }, { record: 'lunch', expectedRevision: 1 }]) {
    const result = api.data.form('stock', options);
    assert.equal(requests.length, 1);
    const { id, ...message } = requests.shift();
    assert.deepEqual(message, { type: 'request', action: 'form', alias: 'stock', changes: options });
    surface.result({ id, value: { saved: true } });
    assert.equal((await result).saved, true);
    assert.equal(requests.length, 0);
  }
});
