import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-singlefile-browser-release-sync';

const ready = newQuickJSWASMModuleFromVariant(variant);
const timers = new Map();
const numberFormats = new Map();
let vm;
let deadline = 0;
let frame = null;
let stopped = false;
let hidden = false;
let dispatch, snapshot;
let continuation = null, slices = 0, inputSequence = 0;

function evaluate(code, milliseconds = 120) {
  deadline = performance.now() + milliseconds;
  const result = vm.evalCode(code);
  if (result.error) { result.error.dispose(); throw new Error('VISUALIZATION_SCRIPT_FAILED'); }
  return result.value;
}
function call(fn, ...args) {
  deadline = performance.now() + 120;
  const result = vm.callFunction(fn, vm.undefined, ...args);
  if (result.error) { result.error.dispose(); throw new Error('VISUALIZATION_SCRIPT_FAILED'); }
  return result.value;
}

function drain() {
  if (stopped || continuation !== null) return;
  deadline = performance.now() + 120;
  const jobs = vm.runtime.executePendingJobs(512);
  if (jobs.error) { jobs.error.dispose(); throw new Error('VISUALIZATION_SCRIPT_FAILED'); }
  if (!vm.runtime.hasPendingJob()) { slices = 0; return; }
  if (++slices >= 16) throw new Error('VISUALIZATION_SCRIPT_FAILED');
  continuation = setTimeout(() => {
    continuation = null;
    try { drain(); if (frame === null) emitFrame(); } catch (error) { fail(error); }
  }, 0);
}

function invoke(method, argument) {
  const name = vm.newString(method);
  const json = vm.newString(JSON.stringify(argument ?? null));
  try { call(dispatch, name, json).dispose(); }
  finally { name.dispose(); json.dispose(); }
  drain();
}
function emitFrame() {
  if (stopped || hidden) return;
  frame = setTimeout(() => {
    frame = null;
    try {
      const rendered = call(snapshot);
      const json = vm.getString(rendered);
      rendered.dispose();
      if (json === 'null') return;
      if (json.length > 1024 * 1024) throw new Error('VISUALIZATION_TOO_LARGE');
      postMessage({ type: 'frame', nodes: JSON.parse(json), inputSequence });
    } catch (error) { fail(error); }
  }, 16);
}
function fail(error) {
  stopped = true;
  clearTimeout(frame);
  clearTimeout(continuation);
  for (const id of timers.keys()) removeTimer(id);
  dispatch?.dispose();
  snapshot?.dispose();
  postMessage({ type: 'error', code: error?.message === 'VISUALIZATION_TOO_LARGE' ? error.message : 'VISUALIZATION_SCRIPT_FAILED' });
  close();
}
function removeTimer(id) {
  clearTimeout(timers.get(id)?.handle);
  timers.delete(id);
}
function expose(name, fn) {
  const handle = vm.newFunction(name, fn);
  vm.setProp(vm.global, name, handle);
  handle.dispose();
}

async function initialize(input) {
  if (vm || stopped) return;
  const module = await ready;
  vm = module.newContext();
  const { html, css, scripts, encodedScripts, ...settings } = input;
  const characters = html.length + css.length + Object.values(scripts).reduce((sum, text) => sum + text.length, 0);
  const mib = 1024 * 1024;
  vm.runtime.setMemoryLimit(Math.min(224 * mib, 48 * mib + 4 * characters));
  vm.runtime.setMaxStackSize(512 * 1024);
  vm.runtime.setInterruptHandler(() => performance.now() > deadline);
  expose('atob', value => vm.newString(atob(vm.getString(value))));
  expose('btoa', value => vm.newString(btoa(vm.getString(value))));
  // Keep the offline library outside QuickJS until the first actual access.
  let suppliedD3 = false;
  expose('__lingxiD3', () => {
    if (suppliedD3) return vm.undefined;
    suppliedD3 = true;
    deadline += 500;
    return vm.newString(LINGXI_D3);
  });
  expose('__lingxiNumberFormat', (number, locale, options) => {
    const language = vm.getString(locale), settings = vm.getString(options);
    if (language.length > 64 || settings.length > 512) throw new Error('Invalid number format');
    const key = JSON.stringify([language, settings]);
    let formatter = numberFormats.get(key);
    if (!formatter) {
      formatter = new Intl.NumberFormat(language, JSON.parse(settings));
      if (numberFormats.size >= 16) numberFormats.clear();
      numberFormats.set(key, formatter);
    }
    return vm.newString(formatter.format(vm.getNumber(number)));
  });
  evaluate(`(() => {
    const format = globalThis.__lingxiNumberFormat;
    delete globalThis.__lingxiNumberFormat;
    const NumberFormat = function(locale = 'en', options = {}) {
      const settings = JSON.stringify(options);
      return Object.freeze({ format: value => format(Number(value), String(locale), settings) });
    };
    globalThis.Intl = Object.freeze({ NumberFormat });
  })()`).dispose();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const sources = new Map(Object.entries(scripts));
  expose('__lingxiScript', key => {
    const source = sources.get(vm.getString(key));
    if (source === undefined) return vm.undefined;
    return vm.newString(encodedScripts ? decoder.decode(Uint8Array.from(atob(source), c => c.charCodeAt(0))) : source);
  });
  expose('__lingxiEmit', payload => {
    const json = vm.getString(payload);
    if (json.length > 131_072 || encoder.encode(json).byteLength > 131_072) return vm.newNumber(0);
    postMessage(JSON.parse(json));
    return vm.newNumber(1);
  });
  expose('__lingxiSchedule', (rawId, rawDelay, rawRepeat) => {
    const id = vm.getNumber(rawId), delay = Math.min(60_000, Math.max(16, vm.getNumber(rawDelay)));
    const repeat = vm.dump(rawRepeat) === true;
    if (timers.size >= 32) return;
    const timer = { handle: null, start: () => { timer.handle = setTimeout(run, delay); } };
    const run = () => {
      if (!timers.has(id) || hidden) return;
      if (!repeat) timers.delete(id);
      try { invoke('timer', id); if (frame === null) emitFrame(); } catch (error) { fail(error); }
      if (repeat && timers.has(id)) timer.start();
    };
    timers.set(id, timer);
    if (!hidden) timer.start();
  });
  expose('__lingxiCancel', handle => removeTimer(vm.getNumber(handle)));
  evaluate(LINGXI_GUEST, 500).dispose();
  // Pass the large strings as VM values instead of compiling them as JS source.
  const fields = vm.newObject();
  dispatch = evaluate('((parse) => (name, text) => __lingxiSurface[name](parse(text)))(JSON.parse)');
  snapshot = evaluate('() => JSON.stringify(__lingxiSurface.snapshot())');
  const setString = (target, key, text) => {
    const handle = vm.newString(text);
    try { vm.setProp(target, key, handle); } finally { handle.dispose(); }
  };
  try {
    setString(fields, 'html', html);
    setString(fields, 'css', css);
    vm.setProp(vm.global, '__lingxiInitialFields', fields);
    evaluate(`(() => {
      const fields = globalThis.__lingxiInitialFields;
      delete globalThis.__lingxiInitialFields;
      __lingxiSurface.initialize(Object.assign(${JSON.stringify(settings)}, fields));
    })()`, Math.min(40_000, 120 + 800 * characters / mib)).dispose();
  } finally {
    fields.dispose();

  }
  try { invoke('start'); } finally { sources.clear(); }
  if (frame === null) emitFrame();
}

onmessage = async ({ data }) => {
  if (stopped) return;
  try {
    if (data.type === 'initialize') { await initialize(data.value); return; }
    if (data.type === 'visibility') {
      const next = Boolean(data.value.hidden);
      if (hidden === next) return;
      hidden = next;
      for (const timer of timers.values()) {
        if (hidden) clearTimeout(timer.handle);
        else timer.start();
      }
      if (hidden) { clearTimeout(frame); frame = null; }
      else if (dispatch) emitFrame();
      return;
    }
    if (vm && data.type === 'canvasAck') {
      invoke(data.type, data.value);
      if (data.value.retry && frame === null) emitFrame();
      return;
    }
    if (!vm || !['event', 'result', 'data', 'layout', 'suspend'].includes(data.type)) return;
    if (data.type === 'event' && data.sequence) inputSequence = data.sequence;
    invoke(data.type, data.value);
    if (frame === null) emitFrame();
  } catch (error) { fail(error); }
};
