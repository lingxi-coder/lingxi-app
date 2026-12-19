// Only references issued for this tab's current document can target a node.
// Isolated-world calls use fixed code, with model input passed strictly as data.
let nextRef = 1;
const interactive = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox',
  'listbox', 'option', 'menuitem', 'slider', 'spinbutton', 'switch', 'tab',
]);

function limit(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid page output limit');
  return value;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  const end = text.lastIndexOf('\n', max);
  return text.slice(0, end > 0 ? end : max) + '\n[Truncated. Full text: ' + text.length + ' characters.]';
}

function lookup(page, ref) {
  const id = page.refs.get(ref);
  if (id === undefined) throw new Error('Unknown or stale element reference. Call read_page again.');
  return id;
}

function describe(nodes, input, page) {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  let root = nodes[0];
  if (input.ref_id !== undefined) {
    const id = lookup(page, input.ref_id);
    root = nodes.find(node => node.backendDOMNodeId === id);
  }
  if (!root) throw new Error('The requested element is not on this page');
  const find = input.action === 'find';
  const depth = find ? Infinity : limit(input.depth, 15, 100);
  const max = limit(input.max_chars, 50_000, 250_000);
  if (input.filter !== undefined && !['all', 'interactive'].includes(input.filter)) throw new Error('Invalid page filter');
  if (find && (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 1024)) throw new Error('A search query is required');
  const terms = find ? input.query.toLowerCase().trim().split(/\s+/) : [];
  const liveIds = new Set(nodes.map(node => node.backendDOMNodeId));
  for (const [id,ref] of page.ids) {
    if (!liveIds.has(id)) { page.ids.delete(id); page.refs.delete(ref); }
  }
  const rows = [];
  const pending = [[root, 0]];
  while (pending.length) {
    const [node, level] = pending.pop();
    const role = node.role?.value || 'generic';
    const name = String(node.name?.value ?? '').replace(/\s+/g, ' ').trim();
    // Never descend from the top document into an embedded document.
    const embedded = /iframe/i.test(role) || (node !== nodes[0] && /webarea/i.test(role));
    if (level < depth && !embedded) {
      for (let i = (node.childIds?.length ?? 0) - 1; i >= 0; i--) {
        const child = byId.get(node.childIds[i]);
        if (child) pending.push([child, level + 1]);
      }
    }
    if (node.ignored || role === 'InlineTextBox' || (input.filter === 'interactive' && !interactive.has(role))) continue;
    const backendId = node.backendDOMNodeId;
    if (find) {
      const searchable = [role, name, role === 'searchbox' ? 'search bar' : '', /box$/.test(role) ? 'input field' : ''].join(' ').toLowerCase();
      if (!backendId || !terms.every(word => searchable.includes(word))) continue;
      if (rows.length === 20) {
        rows.push('More than 20 matches. Use a more specific query.');
        break;
      }
    }
    let reference = '';
    if (backendId) {
      if (!page.ids.has(backendId)) {
        const ref = 'ref_' + nextRef++;
        page.ids.set(backendId, ref);
        page.refs.set(ref, backendId);
      }
      reference = ' [' + page.ids.get(backendId) + ']';
    }
    rows.push((find ? '' : '  '.repeat(level)) + role + (name ? ' ' + JSON.stringify(name) : '') + reference);
  }
  return { text:truncate(rows.join('\n') || (find ? 'No matching elements found.' : ''), max) };
}

// These two functions run in an isolated world of the verified top frame.
function pageText(origin, max) {
  if (location.origin !== origin) throw new Error('Page origin changed');
  const article = document.querySelector('article')?.innerText?.trim();
  const text = article || document.body?.innerText || '';
  return { text:text.slice(0, max), length:text.length };
}

function elementAction(origin, operation, value) {
  if (location.origin !== origin || !this.isConnected || this.ownerDocument !== document) throw new Error('Page or element changed');
  if (operation !== 'form_input') {
    this.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' });
    if (operation === 'scroll_to') return { ok:true };
    const rect = this.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const top = document.elementFromPoint(x, y);
    if (!rect.width || !rect.height || !top || !this.contains(top)) throw new Error('Element is obscured');
    return { coordinate:[x, y] };
  }
  if (this.matches(':disabled') || this.readOnly) throw new Error('Form control is not editable');
  if (this instanceof HTMLSelectElement) {
    const options = [...this.options];
    const option = options.find(item => item.value === String(value)) ?? options.find(item => item.text === String(value));
    if (!option || option.matches(':disabled')) throw new Error('Option is not available');
    this.value = option.value;
  } else if (this instanceof HTMLInputElement && ['checkbox', 'radio'].includes(this.type)) {
    if (typeof value !== 'boolean') throw new Error('A boolean is required');
    this.checked = value;
  } else if (this instanceof HTMLTextAreaElement || (this instanceof HTMLInputElement &&
      !['file', 'password', 'hidden', 'image', 'button', 'reset', 'submit'].includes(this.type))) {
    this.value = String(value);
  } else throw new Error('Unsupported form control');
  this.dispatchEvent(new Event('input', { bubbles:true }));
  this.dispatchEvent(new Event('change', { bubbles:true }));
  return { ok:true };
}

export async function pageAction(input, tabData, send, verify) {
  const { frameTree:{ frame } } = await send('Page.getFrameTree');
  if (!frame.loaderId || new URL(frame.url).origin !== input.expectedOrigin) throw new Error('The tab changed during the request');
  if (tabData.page?.loader !== frame.loaderId || tabData.page.frame !== frame.id) {
    tabData.page = { loader:frame.loaderId, frame:frame.id, refs:new Map(), ids:new Map() };
  }
  const page = tabData.page;
  if (input.action === 'read_page' || input.action === 'find') {
    const { nodes } = await send('Accessibility.getFullAXTree', { frameId:frame.id });
    const current = await send('Page.getFrameTree');
    if (current.frameTree.frame.loaderId !== frame.loaderId) throw new Error('Page changed while reading the accessibility tree');
    return describe(nodes, input, page);
  }
  const text = input.action === 'get_page_text';
  const id = text ? undefined : lookup(page, input.ref);
  if (input.action === 'form_input' && !['string', 'number', 'boolean'].includes(typeof input.value)) throw new Error('A form value is required');
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId:frame.id, worldName:'LingXi tab controls' });
  const { object } = text ? {} : await send('DOM.resolveNode', { backendNodeId:id, executionContextId });
  if (!text && !object?.objectId) throw new Error('Cannot resolve the element. Call read_page again.');
  try {
    const max = limit(input.max_chars, 50_000, 250_000);
    const operation = input.action === 'computer' ? input.operation : input.action;
    const args = text ? [input.expectedOrigin, max] : [input.expectedOrigin, operation, input.value ?? null];
    await verify();
    const reply = await send('Runtime.callFunctionOn', {
      ...(text ? { executionContextId } : { objectId:object.objectId }),
      functionDeclaration:(text ? pageText : elementAction).toString(),
      arguments:args.map(value => ({ value })), returnByValue:true,
    });
    if (reply.exceptionDetails || !reply.result?.value) throw new Error('Element or page could not be accessed. Check the input and call read_page again.');
    const result = reply.result.value;
    if (text && result.length > max) return { text:result.text + '\n[Truncated. Full text: ' + result.length + ' characters.]' };
    return text ? { text:result.text } : result;
  } finally {
    if (object?.objectId) {
      try { await send('Runtime.releaseObject', { objectId:object.objectId }); } catch { /* Detached or navigated. */ }
    }
  }
}
