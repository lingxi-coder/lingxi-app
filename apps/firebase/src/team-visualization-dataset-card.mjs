import { fail, hash, id, packagePartBytes, title as cardTitle } from './team-visualization-contract.mjs';

// This function runs in the shared card VM, with no network or credentials.
// Only the trusted host collects field values and handles Save.
function table(fields, partition) {
  const zh = /^zh/i.test(lingxi.locale);
  const t = (cn, en) => zh ? cn : en;
  const root = document.getElementById('widget');
  function add(parent, tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function button(parent, text, click) {
    const node = add(parent, 'button', text);
    node.setAttribute('type', 'button');
    node.addEventListener('click', click);
    return node;
  }
  const data = lingxi.data;
  const toolbar = add(root, 'header');
  const search = add(toolbar, 'input');
  search.setAttribute('type', 'search');
  search.setAttribute('placeholder', t('筛选本页', 'Filter this page'));
  search.setAttribute('aria-label', search.getAttribute('placeholder'));
  search.addEventListener('input', () => { offset = 0; render(); });
  button(toolbar, t('刷新', 'Refresh'), () => refresh());
  const create = button(toolbar, t('新增', 'Add'), () => begin());
  create.setAttribute('hidden', '');
  const notice = add(root, 'output', t('正在读取…', 'Loading…'));
  notice.setAttribute('aria-live', 'polite');
  const summary = add(root, 'aside');
  const grid = add(root, 'div');
  const footer = add(root, 'footer');
  // The shared VM caps an entire frame at 2500 nodes, including text.
  const windowSize = Math.max(5, Math.floor(1600 / (2 * fields.length + 4)));
  let page, busy = false, sequence = 0, offset = 0, cursors = [];
  const editable = () => page?.access === 'edit';
  const insertable = () => editable() && page.canInsert === true;
  const show = value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const records = () => (page?.records ?? []).filter(item => !item.archived);
  const metrics = fields.filter(field => ['integer', 'number'].includes(field.type));
  let metric = metrics.find(f => /amount|cost|expense|金额|支出|费用/i.test(f.key + f.label)) ?? metrics[0];
  const category = fields.find(f => /^(item|label|name|category|description)$/i.test(f.key)) ?? fields.find(f => f.type === 'string');
  let bars = true;
  function summarize(rows, filtered) {
    if (!metric || !rows.length) return;
    const items = rows.map(row => ({ name: show(row.value[category?.key]) || row.reference.record,
      value: row.value[metric.key] })).filter(item => Number.isFinite(item.value));
    if (!items.length) return;
    const line = add(summary, 'footer');
    if (metrics.length > 1) {
      const select = add(line, 'select');
      select.setAttribute('aria-label', t('数值列', 'Measure'));
      for (const field of metrics) add(select, 'option', field.label).value = field.key;
      select.value = metric.key;
      select.addEventListener('change', () => {
        metric = metrics.find(f => f.key === select.value) ?? metric;
        render();
      });
    } else add(line, 'span', metric.label);
    const scope = filtered ? t('筛选合计', 'Filtered total') : page.cursor || cursors.length
      ? t('本页合计', 'Page total') : t('合计', 'Total');
    const total = items.reduce((sum, item) => sum + item.value, 0);
    // Omit an unsafe total. The source values stay visible in the table.
    if (Math.abs(total) <= Number.MAX_SAFE_INTEGER) {
      add(line, 'strong', scope + ' ' + (Number.isInteger(total) ? total : Number(total.toPrecision(14))));
    }
    button(line, bars ? t('收起图表', 'Hide chart') : t('显示图表', 'Show chart'), () => { bars = !bars; render(); });
    if (!bars) return;
    const maximum = Math.max(...items.map(item => Math.abs(item.value))) || 1;
    const graph = add(summary, 'article');
    for (const item of items) {
      const mark = add(graph, 'div');
      add(mark, 'span', item.name);
      const bar = add(add(mark, 'i'), 'b');
      bar.setAttribute('style', 'width:' + (Math.abs(item.value) / maximum * 100) + '%');
      if (item.value < 0) bar.setAttribute('class', 'negative');
      add(mark, 'span', show(item.value));
    }
  }
  function render() {
    create.toggleAttribute('hidden', !insertable());
    create.toggleAttribute('disabled', busy);
    grid.textContent = '';
    summary.textContent = '';
    footer.textContent = '';
    if (!page) return;
    const query = search.value.trim().toLowerCase();
    const rows = records().filter(row => fields.some(f => show(row.value[f.key]).toLowerCase().includes(query)));
    summarize(rows, Boolean(query));
    if (!rows.length) add(grid, 'p', query ? t('没有匹配记录', 'No matches') : t('暂无记录', 'No records'));
    else {
      const table = add(grid, 'table');
      const headings = add(add(table, 'thead'), 'tr');
      for (const field of fields) add(headings, 'th', field.label);
      if (editable()) add(headings, 'th', '');
      const body = add(table, 'tbody');
      for (const row of rows.slice(offset, offset + windowSize)) {
        const tr = add(body, 'tr');
        for (const field of fields) add(tr, 'td', show(row.value[field.key]));
        if (editable()) button(add(tr, 'td'), t('修改', 'Edit'), () => begin(row)).toggleAttribute('disabled', busy);
      }
    }
    if (offset > 0) button(footer, t('上一组', 'Previous rows'), () => { offset -= windowSize; render(); });
    else if (cursors.length) button(footer, t('上一页', 'Previous'), () => refresh(cursors.slice(0, -1)));
    if (offset + windowSize < rows.length) button(footer, t('下一组', 'More rows'), () => { offset += windowSize; render(); });
    else if (page.cursor) button(footer, t('下一页', 'Next'), () => refresh([...cursors, page.cursor]));
  }
  function receive(snapshot, history) {
    page = snapshot;
    offset = 0;
    cursors = history;
    notice.textContent = editable() ? '' : t('仅查看', 'View only');
    render();
  }
  async function refresh(history = []) {
    const current = ++sequence;
    try {
      const after = history[history.length - 1];
      const snapshot = await data.read('records', after ? { after } : {});
      if (current === sequence) receive(snapshot, history);
    } catch {
      if (current !== sequence) return;
      page = undefined;
      render();
      notice.textContent = t('无法读取，请检查网络和访问权限。', 'Check your connection and access, then refresh.');
    }
  }
  async function begin(row) {
    if (busy || !(row ? editable() : insertable())) return;
    busy = true;
    render();
    try {
      await data.form('records', row ? { record: row.reference.record, expectedRevision: row.reference.revision } : { partition });
      await refresh();
    } catch (error) {
      if (error.message !== 'DATA_CANCELLED') {
        notice.textContent = t('无法编辑，请刷新后检查访问权限。', 'Refresh and check your editing permissions.');
      }
    } finally {
      busy = false;
      render();
    }
  }
  const stop = data.watch('records', snapshot => { sequence++; receive(snapshot, []); });
  lingxi.onSuspend(stop);
}

const styles = `<style>
#widget{font:14px/1.5 system-ui,sans-serif;color:inherit}
#widget header,#widget footer{display:flex;gap:8px;flex-wrap:wrap}
#widget input,#widget select,#widget button{font:inherit;color:inherit;padding:8px 12px;background:transparent;border:1px solid #89939a80;border-radius:8px;min-height:44px;box-sizing:border-box}
#widget input,#widget select{font-size:16px;min-width:0;width:100%}
#widget header input{flex:1 1 120px}
#widget button{cursor:pointer}
#widget button:disabled{opacity:.5}
#widget header button:last-child{background:#12685b;color:white;border-color:#12685b}
#widget output{display:block;margin-top:8px}
#widget aside:not(:empty){margin:12px 0;font-variant-numeric:tabular-nums}
#widget aside footer{align-items:center}
#widget aside select{width:auto;max-width:100%}
#widget aside strong{font-size:18px;margin-right:auto}
#widget article{max-height:175px;overflow:auto}
#widget article div{display:grid;grid-template-columns:28% 1fr auto;gap:10px;align-items:center;padding:5px 0}
#widget article span{white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
#widget article i,#widget article b{display:block;border-radius:4px;height:10px}
#widget article i{background:#89939a30}
#widget article b{background:#168977}
#widget article b.negative{background:#c66b36}
#widget>div{overflow:auto;max-height:480px}
#widget table{border-collapse:collapse;width:100%;text-align:left;font-variant-numeric:tabular-nums}
#widget td,#widget th{border-bottom:1px solid #89939a40;padding:8px;overflow-wrap:anywhere;min-width:4em}
#widget th{font-weight:600}
</style>`;

export function datasetCardPackage(title, schema, partition) {
  if (schema?.type !== 'object' || !schema.properties || Array.isArray(schema.properties)) fail(400, 'INVALID_DATA_REQUEST');
  const fields = Object.keys(schema.properties).sort().map(key => {
    const property = schema.properties[key];
    const type = property?.type;
    if (!id.safeParse(key).success || !schema.required?.includes(key) || !['integer', 'number', 'boolean', 'string'].includes(type)) {
      fail(400, 'INVALID_DATA_REQUEST');
    }
    return { key, label: typeof property.title === 'string' && property.title.trim() || key, type };
  });
  if (!fields.length || fields.length > 32) fail(400, 'INVALID_DATA_REQUEST');
  const formFields = fields.map(({ key: id, label, type }) => ({ id, label, type }));
  const args = JSON.stringify([fields, partition]).replaceAll('<', '\\u003c');
  const bytes = Buffer.from('<div id="widget"></div>' + styles + '<script>(' + table.toString() + ')(...' + args + ')</script>');
  if (bytes.length > packagePartBytes) fail(413, 'VISUALIZATION_TOO_LARGE');
  return { bytes, manifest: { title: cardTitle.parse(title), htmlBytes: bytes.length, assets: [], parts: [hash(bytes)] }, formFields };
}
