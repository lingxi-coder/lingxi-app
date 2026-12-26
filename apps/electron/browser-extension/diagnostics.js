import { originOf, permitsNavigation } from './policy.js';

// State belongs to the worker's session-owned tab and dies with its policy
// generation. Enabling one stream never starts collecting the other.
const MAX_ENTRIES = 256;
const MAX_LINE = 1024;
const MAX_OUTPUT = 24_000;

// tabData is unique to one debugger attachment. Direct CDP and diagnostics may
// both own a domain. Queue their changes so a late disable cannot win a race.
const attachments = new WeakMap();
function domains(tabData) {
  if (!attachments.has(tabData)) attachments.set(tabData, {
    direct:new Set(), observing:new Map(), pending:Promise.resolve(), document:0,
  });
  return attachments.get(tabData);
}
function enqueue(owner, operation) {
  const next = owner.pending.then(operation);
  owner.pending = next.catch(() => undefined);
  return next;
}
async function release(owner, domain, state) {
  if (owner.observing.get(domain) !== state || !state) return;
  owner.observing.delete(domain);
  if (!owner.direct.has(domain)) {
    if (domain === 'Runtime') delete owner.context;
    try { await owner.send(domain + '.disable'); } catch { /* Detached or already disabled. */ }
  }
}
export function clearDiagnostics(tabData, sameDocument = false) {
  if (!tabData) return;
  const owner = domains(tabData);
  owner.document++;
  if (!sameDocument || !owner.direct.has('Runtime')) delete owner.context;
  const state = tabData.diagnostics;
  delete tabData.diagnostics;
  return enqueue(owner, async () => {
    await release(owner, 'Runtime', state);
    await release(owner, 'Network', state);
  });
}
export function directCommand(tabData, send, method, params) {
  if (!/^(Runtime|Network)\.(enable|disable)$/.test(method)) return send(method, params);
  const owner = domains(tabData);
  const [domain, action] = method.split('.');
  return enqueue(owner, async () => {
    if (action === 'disable' && owner.observing.has(domain)) {
      owner.direct.delete(domain);
      return {};
    }
    if (method === 'Runtime.enable') {
      const { frameTree } = await send('Page.getFrameTree');
      owner.frameId = frameTree.frame.id;
    }
    const result = await send(method, params);
    if (action === 'enable') owner.direct.add(domain);
    else {
      owner.direct.delete(domain);
      if (domain === 'Runtime') delete owner.context;
    }
    return result;
  });
}

function append(entries, entry) {
  if (entries.length === MAX_ENTRIES) entries.shift();
  entries.push(entry);
}

function redact(text) {
  if (/authorization|\bauth\b|cookie|password|passwd|secret|credential|bearer|token|api[_-]?key|session[_-]?id|private key|headers?|(?:request|response)[. _-]?body|payload|:\/\/[^/\s]+@|[a-z0-9_-]{32,}/i.test(text)) return '[REDACTED]';
  return text.replace(/[?#][^\s]*/g, '?REDACTED').replace(/[\r\n\t]/g, ' ');
}

function consoleLine(params) {
  // Do not inspect objects, stack frames, headers, or protocol previews.
  const args = params.args?.slice(0, 16).map(arg => {
    if (arg.type === 'string') return arg.value?.slice(0, MAX_LINE);
    if (arg.type === 'number' || arg.type === 'boolean') return String(arg.value);
    return '[object]';
  });
  return redact((args?.join(' ') ?? 'Exception').slice(0, MAX_LINE));
}

function networkEntry(state, params) {
  const { request, documentURL } = params;
  if (params.frameId !== state.frameId || params.loaderId !== state.loaderId ||
      !request || request.url?.length > 8192 || !/^[A-Z]{1,12}$/.test(request.method)) return;
  try {
    if (originOf(documentURL) !== state.origin || !permitsNavigation(state.policy, request.url)) return;
    const url = new URL(request.url);
    // Drop userinfo, query values and fragments before retention or filtering.
    const path = redact(decodeURIComponent(url.pathname)) === '[REDACTED]' ? '/[REDACTED]' : url.pathname;
    const address = (url.origin + path + (url.search ? '?REDACTED' : '')).slice(0, MAX_LINE);
    append(state.network, { url:address, method:request.method });
  } catch { /* Unparseable or unapproved URLs do not enter the log. */ }
}

export function diagnosticEvent(source, method, params, tabData) {
  if (!tabData || source.sessionId !== undefined) return;
  const owner = attachments.get(tabData);
  if (owner && method === 'Runtime.executionContextCreated' && params.context.auxData?.isDefault &&
      params.context.auxData.frameId === (tabData.diagnostics?.frameId ?? owner.frameId)) {
    const { id, origin, auxData } = params.context;
    owner.context = { id, origin, frameId:auxData.frameId };
  }
  if (owner && (method === 'Runtime.executionContextsCleared' ||
      (method === 'Runtime.executionContextDestroyed' && params.executionContextId === owner.context?.id))) delete owner.context;
  const state = tabData?.diagnostics;
  if (!state || state.tabId !== source.tabId) return;
  if ((method === 'Page.frameNavigated' && !params.frame.parentId) ||
      (['Page.navigatedWithinDocument', 'Page.frameDetached'].includes(method) && params.frameId === state.frameId)) {
    void clearDiagnostics(tabData, method === 'Page.navigatedWithinDocument');
    return;
  }
  if (method === 'Network.requestWillBeSent' && state.network) networkEntry(state, params);
  if (method === 'Runtime.executionContextCreated') {
    const ctx = params.context;
    if (ctx.auxData?.frameId === state.frameId && ctx.auxData.isDefault === true && ctx.origin === state.origin) {
      state.contextId = ctx.id;
    }
  }
  if (method === 'Runtime.executionContextsCleared') {
    delete state.contextId;
    if (owner && state.console) void enqueue(owner, () => release(owner, 'Runtime', state));
    delete state.console;
  }
  if (method === 'Runtime.executionContextDestroyed' && params.executionContextId === state.contextId) {
    delete state.contextId;
  }
  if (!state.console || state.contextId === undefined) return;
  if (method === 'Runtime.consoleAPICalled' && params.executionContextId === state.contextId) {
    append(state.console, { level:params.type, message:consoleLine(params) });
  }
  if (method === 'Runtime.exceptionThrown' && params.exceptionDetails.executionContextId === state.contextId) {
    append(state.console, { level:'exception', message:redact(params.exceptionDetails.text.slice(0, MAX_LINE)) });
  }
}

function consoleFilter(pattern) {
  if (pattern === undefined || pattern === '') return () => true;
  // A bounded subset avoids running a backtracking expression on the worker's
  // event loop, which also handles revocation and navigation checks.
  if (typeof pattern !== 'string' || pattern.length > 128 || /[(){}]|\\[1-9]/.test(pattern) ||
      (pattern.match(/[*+?]/g)?.length ?? 0) > 1) throw new Error('Unsupported console pattern. Use a short expression such as error|warning.');
  let expression;
  try { expression = new RegExp(pattern); }
  catch { throw new Error('Invalid console pattern'); }
  return value => expression.test(value);
}

function render(entries, limit, format) {
  const lines = [];
  let length = 0;
  for (let i = entries.length - 1; i >= 0 && lines.length < limit; i--) {
    const line = format(entries[i]);
    if (!line) continue;
    length += line.length + 1;
    if (length > MAX_OUTPUT) break;
    lines.push(line);
  }
  return lines.reverse().join('\n');
}

export async function diagnosticAction(input, tabData, sendCommand, verify) {
  if (input.policy?.fullCdp !== true) {
    await clearDiagnostics(tabData);
    throw new Error('Full CDP access is disabled in Browser settings');
  }
  const { action, tabId, expectedOrigin, policy, limit = 100 } = input;
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error('A valid tabId is required');
  if (action === 'resize_window') {
    const { width, height } = input;
    if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 8192)) throw new Error('Viewport dimensions must be integers between 1 and 8192');
    await verify();
    await sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor:0, mobile:false });
    delete tabData.lastViewport;
    await verify();
    return { text:`Resized tab ${tabId} viewport to ${width}×${height} CSS pixels.` };
  }
  const isConsole = action === 'read_console_messages';
  if (!isConsole && action !== 'read_network_requests') throw new Error('Unknown diagnostic action');
  if (!Number.isSafeInteger(limit) || limit < 1 ||
      [input.clear, input.onlyErrors].some(flag => flag !== undefined && typeof flag !== 'boolean')) throw new Error('Invalid diagnostic options');
  const matches = consoleFilter(input.pattern);
  if (input.urlPattern !== undefined && (typeof input.urlPattern !== 'string' || input.urlPattern.length > MAX_LINE)) throw new Error('Invalid URL pattern');
  const owner = domains(tabData);
  const generation = owner.document;
  await verify();
  const { frameTree:{ frame } } = await sendCommand('Page.getFrameTree');
  if (generation !== owner.document) throw new Error('The browser document changed during observation');
  if (!frame.id || !frame.loaderId || originOf(frame.url) !== expectedOrigin) {
    await clearDiagnostics(tabData);
    throw new Error('The approved browser document changed');
  }
  let state = tabData.diagnostics;
  if (!state || state.origin !== expectedOrigin || state.frameId !== frame.id || state.loaderId !== frame.loaderId ||
      state.policy.revision !== policy.revision || state.tabId !== tabId || state.sessionId !== input.sessionId) {
    if (state) void clearDiagnostics(tabData);
    state = { tabId, sessionId:input.sessionId, origin:expectedOrigin, policy, frameId:frame.id, loaderId:frame.loaderId };
    tabData.diagnostics = state;
  }
  const channel = isConsole ? 'console' : 'network';
  if (!state[channel]) {
    const domain = isConsole ? 'Runtime' : 'Network';
    await enqueue(owner, async () => {
      if (state !== tabData.diagnostics) throw new Error('The browser document changed during observation');
      if (state[channel]) return;
      owner.send = sendCommand;
      owner.observing.set(domain, state);
      try {
        // Ignore historical events replayed during enable until verification succeeds.
        if (!owner.direct.has(domain)) await sendCommand(domain + '.enable', isConsole ? undefined : { maxPostDataSize:0 });
        else if (isConsole && owner.context?.frameId === state.frameId && owner.context.origin === state.origin) {
          state.contextId = owner.context.id;
        }
        await verify();
        if (state !== tabData.diagnostics) throw new Error('The browser document changed during observation');
        state[channel] = [];
      } catch (error) {
        await release(owner, domain, state);
        throw error;
      }
    });
    return { text:`Started observing ${channel} activity in tab ${tabId}. Call ${action} again after the page activity to read it.` };
  }
  const text = render(state[channel], limit, entry => {
    if (!isConsole) return entry.url.includes(input.urlPattern ?? '') && `${entry.method} ${entry.url}`;
    if (input.onlyErrors && !['error', 'exception', 'assert'].includes(entry.level)) return false;
    const line = `[${entry.level}] ${entry.message}`;
    return matches(line) && line;
  });
  if (input.clear) state[channel] = [];
  return { text:text || `No matching ${channel} activity.` };
}
