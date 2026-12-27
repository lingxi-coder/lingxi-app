import { app, BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const url = process.argv.find((arg) => arg.startsWith('http://'));
app.setPath('userData', process.env.LINGXI_TEST_USER_DATA);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const output = process.env.LINGXI_VISUAL_OUTPUT;
mkdirSync(output, { recursive: true });
const checks = [], errors = [];
async function main() {
console.log('Side fixture: starting Electron');
await app.whenReady();
console.log('Side fixture: Electron ready');
const window = new BrowserWindow({ show: false, width: 1440, height: 940, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
window.webContents.on('console-message', (details) => { if (details.level === 'error' || details.level === 3) errors.push(details.message); });
const run = (script) => window.webContents.executeJavaScript(script);
const wait = async (expression) => { const deadline = Date.now() + 10000; while (Date.now() < deadline) { if (await run(expression)) return; await delay(30); } throw new Error(`Timed out ${expression}\n${await run('document.body.innerText')}`); };
const check = async (name, expression) => { const passed = Boolean(await run(expression)); checks.push({ name, passed }); if (!passed) throw new Error(`Failed: ${name}`); };
const mainDraft = async (text) => { await run(`(() => { const input = document.querySelector('[contenteditable="true"]'); input.focus(); input.textContent = ${JSON.stringify(text)}; input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' })); })()`); await delay(40); };
const up = async selector => {
  await run(`(() => { const editor = document.querySelector('${selector}'); editor.focus(); const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Up' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Up' });
  await delay(60);
};
const sideDraft = async (text) => { await run(`(() => { const input = document.querySelector('.side-chat-panel .beta-rich-prompt'); input.focus(); input.textContent = ${JSON.stringify(text)}; const range = document.createRange(); range.selectNodeContents(input.firstChild ?? input); range.collapse(false); window.getSelection().removeAllRanges(); window.getSelection().addRange(range); input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' })); })()`); await delay(40); };
try {
 for (const theme of ['light', 'dark']) {
  console.log('Side fixture: loading', theme);
  await window.loadURL(`${url}?theme=${theme}`);
  console.log('Side fixture: loaded', theme);
  await wait(`document.querySelector('[contenteditable="true"]') && document.body.innerText.includes('The main task is running')`);
  await run('sideFixture.state.delayAck = true');
  await mainDraft('/side What is a Side Chat?');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await check(`${theme}: create retains main draft before ack`, `document.querySelector('[contenteditable="true"]').textContent.includes('/side')`);
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`document.querySelector('.side-chat-panel')?.innerText.includes('A Side Chat keeps')`);
  await wait(`!document.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').disabled && !document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await check(`${theme}: side composer omits parent clock`, `!document.querySelector(".side-chat-panel .composer-toolbar .side-chat-context")`);
  await check(`${theme}: creation requests actual model controls and slash hydration`, `['list_models','get_conversation_controls','refresh_listings'].every(type => sideFixture.state.commands.some(command => command.sideId === 'side-1' && command.type === type))`);
  await check(`${theme}: no duplicate first send`, 'sideFixture.state.creates === 1 && sideFixture.state.promptSubmits === 0');
  await check(`${theme}: created ack clears main draft`, `document.querySelector('[contenteditable="true"]').textContent === ''`);
  await check(`${theme}: side transcript excludes parent context`, `!document.querySelector('.side-chat-panel').innerText.includes('The main task is running')`);
  await check(`${theme}: parent excludes side reply`, `!document.querySelector('.desktop-message-list-view').innerText.includes('A Side Chat keeps')`);
  await check(`${theme}: side navigation shares the only window toolbar`, `(() => { const toolbar = document.querySelector('.desktop-window-toolbar').getBoundingClientRect(); const tab = document.querySelector('.side-chat-tab').getBoundingClientRect(); return !document.querySelector('.side-chat-header, .runtime-inspector-header') && tab.top >= toolbar.top && tab.bottom <= toolbar.bottom && document.querySelectorAll('.desktop-inspector-trigger').length === 1 && getComputedStyle(document.querySelector('.desktop-inspector-trigger')).display !== 'none'; })()`);
  await run(`document.querySelector('.desktop-inspector-trigger').click()`);
  await wait(`!document.querySelector('.side-chat-panel')`);
  await run(`document.querySelector('[aria-label="Select Side Chat"]').click()`);
  await wait(`document.querySelector('.side-chat-panel')`);
  await delay(100);
  writeFileSync(join(output, `side-${theme}-440.png`), (await window.webContents.capturePage()).toPNG());
  await check(`${theme}: default width shows model and effort without toolbar overflow`, `(() => { const panel = document.querySelector('.side-chat-panel'); return [...panel.querySelectorAll('.composer-model-control > button, .composer-permission-control > button')].every(label => getComputedStyle(label).display !== 'none') && panel.querySelector('.side-chat-panel .composer-toolbar').scrollWidth <= panel.querySelector('.side-chat-panel .composer-toolbar').clientWidth; })()`);
  await check(`${theme}: input and toolbar match main composer metrics`, `(() => { const side = document.querySelector('.side-chat-composer'); const main = document.querySelector('.beta-composer:not(.side-chat-composer)'); const sideInput = getComputedStyle(side.querySelector('.beta-rich-prompt')); const mainInput = getComputedStyle(main.querySelector('.beta-rich-prompt')); return ['paddingTop','paddingLeft','paddingBottom','lineHeight','minHeight'].every(key => sideInput[key] === mainInput[key]) && getComputedStyle(side.querySelector('.composer-toolbar')).minHeight === getComputedStyle(main.querySelector('.composer-toolbar')).minHeight; })()`);
  await check(`${theme}: assistant messages use the same left and right gutters in both chats`, `(() => {
    const gutters = (selector) => {
      const stage = document.querySelector(selector + ' .desktop-stage');
      const feed = stage.querySelector('.desktop-stage-feed');
      const message = feed.querySelector('[data-message-role="assistant"]').getBoundingClientRect();
      // Exclude the centered feed's auto margins, the main summary rail and the scrollbar.
      const margins = getComputedStyle(feed);
      const width = stage.parentElement.clientWidth - (stage.offsetWidth - stage.clientWidth);
      const left = message.left - stage.getBoundingClientRect().left;
      return [left - parseFloat(margins.marginLeft), width - left - message.width - parseFloat(margins.marginRight)];
    };
    const main = gutters('.desktop-message-list-view');
    return gutters('.side-chat-panel').every((gap, i) => gap > 0 && Math.abs(gap - main[i]) < 1);
  })()`);
  await check(`${theme}: message gap fits actions without a reserved action row`, `(() => { const panel = document.querySelector('.side-chat-panel'); const row = panel.querySelector('.transcript-row[data-message-role="user"]'); const next = row.nextElementSibling; const actions = row.querySelector('.user-message-actions'); const gap = next.getBoundingClientRect().top - row.getBoundingClientRect().bottom; return gap === 24 && getComputedStyle(actions).position === 'absolute' && actions.getBoundingClientRect().bottom <= next.getBoundingClientRect().top; })()`);
  await check(`${theme}: side and main composer baselines align`, `Math.abs(document.querySelector('.side-chat-composer').getBoundingClientRect().bottom - document.querySelector('.beta-composer:not(.side-chat-composer)').getBoundingClientRect().bottom) <= 1`);
  for (const steps of [9, 12]) {
    await run(`(() => { const separator = document.querySelector('[aria-label="Resize Side Chat"]'); for (let i = 0; i < ${steps}; i++) separator.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowLeft', bubbles:true})); })()`);
    await delay(80);
    await check(`${theme}: expanded picker labels return without toolbar overflow (${steps})`, `(() => { const panel = document.querySelector('.side-chat-panel'); const toolbar = panel.querySelector('.side-chat-panel .composer-toolbar'); return [...panel.querySelectorAll('.composer-model-control > button, .composer-permission-control > button')].every(label => getComputedStyle(label).display !== 'none') && toolbar.scrollWidth <= toolbar.clientWidth; })()`);
    writeFileSync(join(output, `side-${theme}-wide-${steps}.png`), (await window.webContents.capturePage()).toPNG());
  }
  await run(`(() => { const separator = document.querySelector('[aria-label="Resize Side Chat"]'); for (let i = 0; i < 25; i++) separator.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true})); })()`);
  await sideDraft('keep this hidden draft');
  await run(`document.querySelector('[aria-label="Hide Side Chat"]').click()`);
  await check(`${theme}: hide retains reopen control`, `!document.querySelector('.side-chat-panel') && document.querySelector('[aria-label="Reopen Side Chat"]')`);
  await run(`document.querySelector('[aria-label="Reopen Side Chat"]').click()`);
  await check(`${theme}: reopen preserves draft`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'keep this hidden draft'`);
  await run(`(() => {
    const file = new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'slow.png', {type:'image/png'});
    const read = file.arrayBuffer.bind(file);
    file.arrayBuffer = () => new Promise(resolve => { sideFixture.finishRead = () => resolve(read()); });
    const event = new Event('drop', { bubbles:true, cancelable:true });
    Object.defineProperty(event, 'dataTransfer', {value:{files:[file]}});
    document.querySelector('.side-chat-composer').dispatchEvent(event);
  })()`);
  await wait(`!!sideFixture.finishRead && document.querySelector('[aria-label="Send Side Chat message"]').disabled`);
  await run(`document.querySelector('.side-chat-panel .beta-rich-prompt').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); sideFixture.finishRead()`);
  await wait(`document.querySelector('.side-chat-composer .composer-image-remove') && document.querySelector('[aria-label="Send Side Chat message"]:enabled')`);
  await check(`${theme}: image conversion cannot leak into the next draft`, `!sideFixture.state.promptSubmits && document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'keep this hidden draft'`);
  await run(`document.querySelector('.side-chat-composer .composer-image-remove').click()`);
  await sideDraft('每隔10分钟检查构建状态');
  await run(`document.querySelector('.side-chat-panel .beta-rich-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await wait(`document.body.innerText.includes('Run long-running tasks in the main chat')`);
  await check(`${theme}: recurring text is not submitted`, `!sideFixture.state.promptSubmits && !sideFixture.state.parentPrompts.length`);
  await sideDraft('/loop 5m check status');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.body.innerText.includes('Run long-running tasks in the main chat')`);
  await check(`${theme}: long tasks stay in the draft and never reach either chat`, `!sideFixture.state.commands.some(c => c.type === 'run_slash_command') && !sideFixture.state.parentPrompts.length && document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '/loop 5m check status'`);
  await sideDraft('/side nested is forbidden');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('.side-chat-notice')?.innerText.includes('not allowed')`);
  await check(`${theme}: failed input retains draft`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '/side nested is forbidden'`);
  await sideDraft('new successful side question');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await check(`${theme}: side draft clears on local acceptance`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '' && document.querySelector('.side-chat-panel .desktop-stage').innerText.includes('new successful side question')`);
  await sideDraft('new successful side question');
  await wait(`document.querySelector('[aria-label="Send Side Chat message"]:enabled')`);
  await check(`${theme}: a late ack preserves identical new text`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'new successful side question'`);
  await sideDraft('');
  await wait(`document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === ''`);
  await run(`document.querySelector('[aria-label="New Side Chat"]').click()`);
  await wait(`document.querySelector('[aria-label="Select Side Chat"]').options.length === 2`);
  await check(`${theme}: multiple sides selectable`, `document.querySelector('[aria-label="Select Side Chat"]').value === 'side-2'`);
  await check(`${theme}: empty side has a centered dedicated welcome`, `(() => { const panel = document.querySelector('.side-chat-panel'); const empty = panel.querySelector('.side-chat-empty'); const body = panel.querySelector('.side-chat-body').getBoundingClientRect(); const welcome = empty.getBoundingClientRect(); return empty.querySelector('h2').textContent === 'Side Chat' && empty.textContent.includes('restored with the main chat') && !panel.querySelector('.desktop-empty-steps') && Math.abs((welcome.top + welcome.bottom) / 2 - (body.top + body.bottom) / 2) < 1; })()`);
  await delay(100);
  writeFileSync(join(output, `side-${theme}-empty.png`), (await window.webContents.capturePage()).toPNG());
  await sideDraft('prompt admitted during picker hydration');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === ''`);
  await check(`${theme}: hydration does not mute a new prompt`, `document.querySelector('.side-chat-panel').innerText.includes('prompt admitted during picker hydration')`);

  await run(`(() => { const select = document.querySelector('[aria-label="Select Side Chat"]'); select.value = 'side-1'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await check(`${theme}: previous side timeline retained`, `document.querySelector('.side-chat-panel').innerText.includes('new successful side question')`);
  await run('sideFixture.state.holdNextTurn = true');
  await sideDraft('a real admitted turn to cancel');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('[aria-label="Stop Side Chat"]:enabled')`);
  const beforeQueue = await run('sideFixture.state.promptSubmits');
  await sideDraft('follow-up draft');
  await run(`document.querySelector('.side-chat-panel .beta-rich-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))`);
  await check(`${theme}: IME confirmation does not submit`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'follow-up draft' && document.querySelector('.side-chat-panel [aria-label="Send pending message"]:enabled')`);
  await sideDraft('first waiting message');
  await run(`document.querySelector('.side-chat-panel [aria-label="Send pending message"]').click()`);
  await wait(`document.querySelector('[aria-label="Stop Side Chat"]:enabled')`);
  await sideDraft('second waiting message');
  await run(`document.querySelector('.side-chat-panel .beta-rich-prompt').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await wait(`document.querySelector('[aria-label="Stop Side Chat"]:enabled')`);
  await check(`${theme}: running side accepts pending text without interrupting`, `sideFixture.state.promptSubmits === ${beforeQueue} && document.querySelector('.side-chat-panel').innerText.includes('second waiting message')`);
  await up('.side-chat-panel .beta-rich-prompt');
  await check(`${theme}: Up edits only the last waiting side message`, `
    document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'second waiting message' &&
    document.querySelectorAll('.side-chat-panel [data-delivery="pending"]').length === 1 &&
    document.querySelector('.side-chat-panel [data-delivery="pending"]').innerText.includes('first waiting message') &&
    sideFixture.state.promptSubmits === ${beforeQueue}`);
  await window.webContents.insertText(' edited');
  await run(`document.querySelector('.side-chat-panel [aria-label="Send pending message"]').click()`);
  await wait(`document.querySelectorAll('.side-chat-panel [data-delivery="pending"]').length === 2`);
  await run(`sideFixture.state.busyOnce = true; sideFixture.state.holdNextTurn = true; sideFixture.inner('side-1', {type:'turn_ended', outcome:{type:'end_turn'}})`);
  await wait(`sideFixture.state.promptSubmits === ${beforeQueue + 1} && document.querySelector('[aria-label="Stop Side Chat"]:enabled') && !document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await run(`sideFixture.state.holdNextTurn = true; sideFixture.inner('side-1', {type:'turn_ended', outcome:{type:'end_turn'}})`);
  await wait(`sideFixture.state.promptSubmits === ${beforeQueue + 2} && document.querySelector('[aria-label="Stop Side Chat"]:enabled') && !document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await check(`${theme}: pending prompts stay ordered and appear once`, `(() => { const text = document.querySelector('.side-chat-panel').innerText; return text.split('first waiting message').length === 2 && text.split('second waiting message').length === 2 && text.indexOf('first waiting message') < text.indexOf('second waiting message edited') && !sideFixture.state.parentPrompts.length; })()`);
  await run(`document.querySelector('[aria-label="Stop Side Chat"]:enabled').click()`);
  await wait(`document.querySelector('[aria-label="Send Side Chat message"]')`);
  await sideDraft('send after cancel acknowledgement');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === ''`);
  await wait(`!document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await check(`${theme}: cancel ack permits the next prompt without a turn-start shim`, `document.querySelector('.side-chat-panel').innerText.includes('send after cancel acknowledgement')`);
  await run('sideFixture.state.commands = []; sideFixture.reconnect()');
  await wait(`['list_models','get_conversation_controls','refresh_listings'].every(type => sideFixture.state.commands.some(command => command.sideId === 'side-1' && command.type === type))`);
  await wait(`!document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await run('sideFixture.state.commands = []');
  await run(`document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').click()`);
  await wait(`document.querySelectorAll('.side-chat-panel .composer-toolbar .composer-permission-choice').length === 3`);
  await run('sideFixture.state.delayAck = true');
  await run(`document.querySelectorAll('.side-chat-panel .composer-toolbar .composer-permission-choice')[1].click()`);
  await check(`${theme}: permission change locks prompt admission`, `document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await wait(`document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').innerText.includes('Auto')`);
  await wait(`!document.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').disabled`);
  await run('sideFixture.state.delayAck = false');
  await run(`document.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').click()`);
  await wait(`document.querySelector('.side-chat-panel .composer-toolbar [role="menuitem"]')`);
  await run(`document.querySelector('.side-chat-panel .composer-toolbar [role="menuitem"]').click()`);
  await wait(`document.querySelector('.side-chat-panel .composer-toolbar [role="menuitemradio"][aria-checked="false"]')`);
  await delay(180);
  await check(`${theme}: model option is clickable inside the side panel`, `(() => {
    const row = document.querySelector('.side-chat-panel .composer-toolbar [role="menuitemradio"][aria-checked="false"]');
    const rect = row.getBoundingClientRect();
    return rect.left >= document.querySelector('.side-chat-panel').getBoundingClientRect().left &&
      row.contains(document.elementFromPoint(rect.left + 24, rect.top + rect.height / 2));
  })()`);
  writeFileSync(join(output, `model-${theme}.png`), (await window.webContents.capturePage()).toPNG());
  await run(`document.querySelector('.side-chat-panel .composer-toolbar [role="menuitemradio"][aria-checked="false"]').click()`);
  await wait(`sideFixture.state.commands.some(command => command.type === 'set_model') && sideFixture.state.commands.some(command => command.type === 'get_conversation_controls')`);
  await wait(`sideFixture.state.commands.some(command => command.type === 'set_model' && command.sideId === 'side-1') && document.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').innerText.includes('6 Sol')`);
  await check(`${theme}: reconnect rehydrates model and controls`, `!document.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').disabled`);
  await sideDraft('/pl');
  await wait(`document.querySelector('.side-chat-panel .slash-command-row')?.title.startsWith('/plan')`);
  await run(`document.querySelector('.side-chat-panel .slash-command-row').click()`);
  await wait(`document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '/plan '`);
  await sideDraft('/plan inspect project');
  await run('sideFixture.state.commands = []; sideFixture.state.rejectNext = true');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('.side-chat-notice')?.innerText.includes('not allowed')`);
  await check(`${theme}: rejected plan retains draft without sending`, `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '/plan inspect project' && !sideFixture.state.commands.some(c => c.type === 'send_prompt')`);
  await run(`sideFixture.state.delayAck = true; sideFixture.state.commands = []; document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await check(`${theme}: plan admission locks permission picker`, `document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').disabled`);
  await wait(`document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === '' && document.querySelector('.side-chat-panel .desktop-stage').innerText.includes('inspect project')`);
  await check(`${theme}: side plan leaves the approval selection intact`, `sideFixture.state.commands.filter(c => c.sideId === 'side-1').map(c => c.type).join(',') === 'set_plan_mode,send_prompt' && !sideFixture.state.parentPrompts.length && document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').innerText.includes('Auto')`);
  await run('sideFixture.state.delayAck = false');
  await wait(`document.querySelector('.side-chat-panel button[aria-label="Close Plan mode"]:enabled')`);
  await run(`document.querySelector('.side-chat-panel button[aria-label="Close Plan mode"]').click()`);
  await wait(`!document.querySelector('.side-chat-panel button[aria-label="Close Plan mode"]')`);
  await check(`${theme}: closing side plan preserves Auto`, `!sideFixture.state.commands.some(c => c.type === 'set_permission_mode') && document.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').innerText.includes('Auto')`);
  await sideDraft('/review-doc sample.md');
  await run(`document.querySelector('[aria-label="Send Side Chat message"]').click()`);
  await wait(`document.querySelector('.side-chat-panel .desktop-stage').innerText.includes('Skill completed.')`);
  await check(`${theme}: skill turn shows the invocation once`, `document.querySelectorAll('.side-chat-panel .user-slash-command[data-command-name="review-doc"]').length === 1 && document.querySelector('.side-chat-panel .user-slash-command-arguments').innerText === 'sample.md'`);
  await check(`${theme}: side stop leaves parent running`, `document.querySelector('[aria-label="Send pending message"]') !== null`);
  await run(`(() => { for (let i = 0; i < 18; i++) { sideFixture.inner('side-1', {type:'text_delta',text:'Long side transcript for independent scrolling.\\n\\n'}); sideFixture.inner('side-1', {type:'message_complete'}); } })()`);
  await delay(100);
  const geometry = await run(`(() => { const panel = document.querySelector('.side-chat-panel'); const stage = panel.querySelector('.desktop-stage'); const composer = panel.querySelector('.side-chat-composer'); const model = panel.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button'); const effort = panel.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button'); const send = panel.querySelector('[aria-label="Send Side Chat message"]'); stage.scrollTop = 0; return { width: panel.getBoundingClientRect().width, composerTop: composer.getBoundingClientRect().top, stageBottom: stage.getBoundingClientRect().bottom, scrollable: stage.scrollHeight > stage.clientHeight, modelWidth: model.getBoundingClientRect().width, effortWidth: effort.getBoundingClientRect().width, sendVisible: send.getBoundingClientRect().right <= panel.getBoundingClientRect().right }; })()`);
  checks.push({ name: `${theme}: 440px independent scroll and fixed composer`, passed: geometry.width === 440 && geometry.scrollable && geometry.stageBottom <= geometry.composerTop && geometry.modelWidth > 0 && geometry.effortWidth > 0 && geometry.sendVisible, geometry });
  await run(`sideFixture.emit({type:'side_chat_permission',side_id:'side-1',request:{request_id:72,kind:{type:'tool_use_confirm',tool_name:'WebFetch',tool_input_json:JSON.stringify({url:'https://example.org/',prompt:'Read the documentation. '.repeat(120)}),default_allow:false},suppress_always_allow_rule:true}})`);
  await wait(`document.querySelector('.side-chat-interactions .permission-prompt-inline')`);
  await check(`${theme}: long permission scrolls above visible actions`, `(() => {
    const card = document.querySelector('.side-chat-interactions');
    const body = card.querySelector('.inline-interaction-body');
    const footer = card.querySelector('.inline-interaction-footer').getBoundingClientRect();
    body.scrollTop = body.scrollHeight;
    return body.scrollTop > 0 && footer.bottom <= card.getBoundingClientRect().bottom &&
      footer.bottom <= document.querySelector('.side-chat-composer').getBoundingClientRect().top &&
      [...card.querySelectorAll('button')].every(b => b.getBoundingClientRect().bottom <= footer.bottom);
  })()`);
  await delay(180);
  const wheel = async (selector, deltaY) => {
    const point = await run(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}; })()`);
    window.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    await delay(350);
    await check(`${theme}: wheel target ${selector} ${deltaY}`, `document.querySelector('${selector}').contains(document.elementFromPoint(${point.x}, ${point.y}))`);
    window.webContents.sendInputEvent({ type: 'mouseWheel', ...point, deltaX: 0, deltaY });
    await delay(180);
  };
  const detail = '.side-chat-interactions .inline-interaction-body';
  const transcript = '.side-chat-panel .desktop-stage';
  await wheel(detail, 300);
  await check(`${theme}: permission details wheel up`, `((el) => el.scrollTop + el.clientHeight < el.scrollHeight - 1)(document.querySelector('${detail}'))`);
  await run(`document.querySelector('${transcript}').scrollTop = 0`);
  await wheel(transcript, -220);
  await check(`${theme}: transcript wheel down`, `document.querySelector('${transcript}').scrollTop > 0`);
  await wheel(transcript, 400);
  await check(`${theme}: transcript wheel up`, `document.querySelector('${transcript}').scrollTop === 0`);
  await run(`document.querySelector('${detail}').scrollTop = 0`);
  await delay(200);
  writeFileSync(join(output, `permission-${theme}.png`), (await window.webContents.capturePage()).toPNG());
  window.setContentSize(1320, 620);
  await delay(200);
  await check(`${theme}: short window keeps both approval buttons clickable`, `(() => {
    const buttons = [...document.querySelectorAll('.side-chat-interactions footer button')];
    return buttons.length === 2 && buttons.every(button => {
      const rect = button.getBoundingClientRect();
      return rect.bottom < document.querySelector('.side-chat-composer').getBoundingClientRect().top &&
        button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 3));
    });
  })()`);
  window.setContentSize(1440, 940);
  await delay(120);
  await run(`sideFixture.inner('side-1',{type:'permission_request_resolved',request_id:72})`);
  await run(`(() => { const separator = document.querySelector('[aria-label="Resize Side Chat"]'); for(let i = 0; i < 8; i++) separator.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', bubbles:true })); })()`);
  await delay(100);
  await check(`${theme}: minimum 320 keeps model permission send visible`, `(() => { const panel = document.querySelector('.side-chat-panel'); return panel.getBoundingClientRect().width === 320 && panel.querySelector('.side-chat-panel .composer-toolbar .composer-model-control > button').getBoundingClientRect().width > 0 && panel.querySelector('.side-chat-panel .composer-toolbar .composer-permission-control > button').getBoundingClientRect().width > 0 && panel.querySelector('[aria-label="Send Side Chat message"]').getBoundingClientRect().right <= panel.getBoundingClientRect().right; })()`);
  writeFileSync(join(output, `side-${theme}-320.png`), (await window.webContents.capturePage()).toPNG());
  const finding = { file: 'src/' + 'long-path/'.repeat(10) + 'app.ts', line: 42, summary: '检查输入' };
  const formatted = JSON.stringify([finding], null, 2);
  await run(`sideFixture.inner('side-1', {type:'turn_started', turn_id:42})`);
  const append = (text) => run(`sideFixture.inner('side-1', {type:'text_delta', text:${JSON.stringify(text)}})`);
  const verifyCopy = (step) => check(`${theme}: copy keeps the full JSON array ${step}`, `(() => {
    const cards = document.querySelectorAll('.side-chat-panel .code-card');
    if (cards.length !== 1) return false;
    const original = window.lingxi.copyText;
    let copied;
    window.lingxi.copyText = async text => { copied = text; };
    try {
      cards[0].querySelector('.code-card-copy').click();
      return copied?.trim() === ${JSON.stringify(formatted)};
    } finally { window.lingxi.copyText = original; }
  })()`);
  await append('[\n\n' + JSON.stringify(finding) + '\n\n');
  await wait(`document.querySelector('.side-chat-panel .desktop-stage').textContent.includes(${JSON.stringify(finding.file)})`);
  await check(`${theme}: an unfinished array does not offer to copy its inner object`, `!document.querySelector('.side-chat-panel .code-card-copy')`);
  await append(']');
  await wait(`document.querySelector('.side-chat-panel .code-card code[data-language="json"]')`);
  await verifyCopy('before the summary');
  await append('\n\n已修复 `app.ts`');
  await wait(`document.querySelector('.side-chat-panel .code-card + .markdown-paragraph .markdown-inline-code')?.textContent === 'app.ts'`);
  await verifyCopy('after the summary');
  await check(`${theme}: only the code card scrolls horizontally at 320px`, `(() => {
    const panel = document.querySelector('.side-chat-panel');
    const stage = panel.querySelector('.desktop-stage');
    const scroll = stage.querySelector('.code-card-scroll');
    scroll.scrollLeft = 32;
    return panel.offsetWidth === 320 && scroll.scrollLeft > 0 && stage.scrollWidth === stage.clientWidth &&
      panel.scrollWidth === panel.clientWidth;
  })()`);
  await run(`sideFixture.inner('side-1', {type:'turn_ended', turn_id:42, outcome:{type:'completed'}})`);
  await run(`sideFixture.state.failCleanup = true; document.querySelector('[aria-label="End Side Chat"]').click()`);
  await wait(`document.querySelector('.side-chat-notice')?.innerText.includes('Cleanup')`);
  await check(`${theme}: failed cleanup retains a read-only chat and enables retry`, `!document.querySelector('[aria-label="End Side Chat"]').disabled && document.querySelector('.side-chat-panel .beta-rich-prompt').contentEditable === 'false' && document.querySelector('[aria-label="End Side Chat"]').title.includes('Retry ending')`);
  await run(`sideFixture.state.failCleanup = false; document.querySelector('[aria-label="End Side Chat"]').click()`);
  await wait(`document.querySelector('[aria-label="Select Side Chat"]').options.length === 1`);
  await check(`${theme}: retry ends only the failed side and keeps the parent running`, `document.querySelector('[aria-label="Select Side Chat"]').value === 'side-2' && document.querySelector('[aria-label="Send pending message"]') !== null`);
  await run('sideFixture.state.rejectNext = true');
  await mainDraft('/side retain failed creation');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await delay(80);
  await check(`${theme}: failed creation preserves parent draft`, `document.querySelector('[contenteditable="true"]').textContent === '/side retain failed creation'`);
  await mainDraft('/side original creation text');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await mainDraft('/side newer typing');
  await delay(450);
  await check(`${theme}: newer parent draft survives successful creation ack`, `document.querySelector('[contenteditable="true"]').textContent === '/side newer typing'`);
  await check(`${theme}: duplicate creation ack retains side transcript`, `(() => { const selected = document.querySelector('[aria-label="Select Side Chat"]').value; sideFixture.emit({type:'side_chat_created',request_id:'old',side_id:selected}); return true; })()`);
  await delay(40);
  await check(`${theme}: side transcript survives duplicate ack`, `document.querySelector('.side-chat-panel').innerText.includes('original creation text')`);

  await mainDraft('/side explain ');
  await run(`(() => { const editor = document.querySelector('[contenteditable="true"]'); const token = document.createElement('a'); token.dataset.fileMention = 'src/app.ts'; token.contentEditable = 'false'; token.textContent = '@app.ts'; editor.append(token); editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' })); sideFixture.state.beforeMentionCreates = sideFixture.state.creates; })()`);
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`sideFixture.state.creates === sideFixture.state.beforeMentionCreates + 1 && document.querySelector('.side-chat-panel').innerText.includes('@app.ts')`);
  await check(`${theme}: rich-file mention creates side with refs`, `sideFixture.state.creationInputs.at(-1) === '@src/app.ts\\n\\nexplain' && document.querySelector('.side-chat-panel').innerText.includes('@app.ts') && document.querySelector('.side-chat-panel').innerText.includes('explain') && sideFixture.state.parentPrompts.length === 0`);
  await mainDraft('/sideways explain ');
  await run(`(() => { const editor = document.querySelector('[contenteditable="true"]'); const token = document.createElement('a'); token.dataset.fileMention = 'src/app.ts'; token.contentEditable = 'false'; token.textContent = '@app.ts'; editor.append(token); editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' })); })()`);
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`sideFixture.state.parentPrompts.length === 1`);
  await check(`${theme}: sideways rich-file prompt stays parent`, `sideFixture.state.creates === sideFixture.state.beforeMentionCreates + 1 && sideFixture.state.parentPrompts[0].includes('/sideways explain') && sideFixture.state.parentPrompts[0].includes('@src/app.ts')`);
  await mainDraft('edit this follow-up');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`sideFixture.parentQueue.size === 2 && document.querySelectorAll('[data-delivery="pending"]').length === 2`);
  const parentEditor = '.beta-composer:not(.side-chat-composer) .beta-rich-prompt';
  await up(parentEditor);
  await check(`${theme}: Up withdraws only the newest main prompt after host ACK`, `
    document.querySelector('${parentEditor}').textContent === 'edit this follow-up' &&
    sideFixture.parentQueue.size === 1 && !document.querySelector('.desktop-message-list-view .desktop-stage').innerText.includes('edit this follow-up')`);
  await up(parentEditor);
  await check(`${theme}: an editable draft protects the previous waiting prompt`, `sideFixture.parentQueue.size === 1 && document.querySelector('${parentEditor}').textContent === 'edit this follow-up'`);
  await mainDraft('revised follow-up');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`sideFixture.parentQueue.size === 2`);
  await check(`${theme}: only the revised main prompt is queued for delivery`, `[...sideFixture.parentQueue.values()].slice(1).join() === 'revised follow-up'`);
  await up(parentEditor);
  await wait(`document.querySelector('${parentEditor}').textContent === 'revised follow-up'`);
  await mainDraft('');
  await up(parentEditor);
  await check(`${theme}: withdrawal restores the original file token`, `!sideFixture.parentQueue.size && !document.querySelector('[data-delivery="pending"]') && document.querySelector('${parentEditor} [data-file-mention]')?.dataset.fileMention === 'src/app.ts'`);
  await mainDraft('already starting');
  await run(`document.querySelector('[aria-label="Send pending message"]').click()`);
  await wait(`sideFixture.parentQueue.size === 1`);
  const promoted = await run(`(() => { const [id] = sideFixture.parentQueue.keys(); sideFixture.parentQueue.delete(id); return id; })()`);
  await up(parentEditor);
  await check(`${theme}: a lost race to engine start leaves both transcript and editor intact`, `
    document.querySelector('${parentEditor}').textContent === '' &&
    document.querySelector('.desktop-message-list-view [data-delivery="pending"]').innerText.includes('already starting')`);
  await run(`sideFixture.emit({type:'turn_started',turn_id:${promoted}})`);
  await wait(`!document.querySelector('[data-delivery="pending"]')`);
  await up(parentEditor);
  await check(`${theme}: the started prompt returns to ordinary history`, `
    document.querySelector('${parentEditor}').textContent === 'already starting' &&
    document.querySelector('.desktop-message-list-view .desktop-stage').innerText.includes('already starting')`);

  const selected = await run(`document.querySelector('[aria-label="Select Side Chat"]').value`);
  await window.loadURL(`${url}?theme=${theme}&restored=${selected}`);
  await wait(`document.querySelector('.side-chat-panel')?.innerText.includes('Recovered child reply')`);
  await check(`${theme}: renderer restart restores the selected side without sending anything`,
    `document.querySelector('[aria-label="Select Side Chat"]').value === '${selected}' && document.querySelector('.side-chat-panel').innerText.includes('Recovered child prompt') && !sideFixture.state.creates && !sideFixture.state.promptSubmits && !sideFixture.state.parentPrompts.length`);
  await run(`document.querySelector('.desktop-inspector-trigger').click()`);
  await wait(`!document.querySelector('.side-chat-panel')`);
  await window.loadURL(`${url}?theme=${theme}&restored=${selected}&hidden=1`);
  await wait(`!!document.querySelector('[aria-label="Select Side Chat"]')`);
  await check(`${theme}: hidden side stays available after restart`, `!document.querySelector('.side-chat-panel')`);
  await run(`document.querySelector('[aria-label="Select Side Chat"]').click()`);
  await wait(`document.querySelector('.side-chat-panel .composer-surface')`);
  await check(`${theme}: no Goal controls on ordinary threads`, `!document.querySelector('.goal-status')`);
  await run(`sideFixture.inner('${selected}', {type:'message_complete',message:{role:'user',blocks:[{type:'text',text:'/goal test child objective'}]}})`);
  await wait(`document.querySelector('.side-chat-panel .goal-status')?.innerText.includes('test child objective')`);
  await check(`${theme}: Goal belongs to the child alone`, `document.querySelectorAll('.goal-status').length === 1 && !!document.querySelector('.side-chat-panel [aria-label="Resume goal"]')`);
  await run(`document.querySelector('.side-chat-panel [aria-label="Resume goal"]').click()`);
  await wait(`document.body.innerText.includes('Run long-running tasks in the main chat')`);
  await check(`${theme}: child Goal cannot control parent execution`, `!sideFixture.state.parentPrompts.length && !sideFixture.state.promptSubmits && document.querySelector('.side-chat-panel [aria-label="Clear goal"]').disabled`);
  await run(`sideFixture.inner('${selected}', {type:'message_complete',message:{role:'user',blocks:[{type:'text',text:'/goal clear'}]}})`);
  await wait(`!document.querySelector('.goal-status')`);
  await window.loadURL(`${url}?theme=${theme}&restored=${selected}&long=1`);
  await wait(`document.querySelector('.side-chat-panel .transcript-history-loader button')`);
  await check(`${theme}: recovered compact is terminal and only recent turns are visible`,
    `!document.querySelector('.side-chat-panel .compact-status-elapsed') && document.querySelector('.side-chat-panel').innerText.includes('Compaction cancelled') && !document.querySelector('.side-chat-panel').innerText.includes('Recovered child prompt')`);
  await run(`document.querySelector('.side-chat-panel .transcript-history-loader button').click()`);
  await wait(`!document.querySelector('.side-chat-panel .transcript-history-loader')`);
  await check(`${theme}: earlier Side Chat turns load without resending a prompt`,
    `document.querySelector('.side-chat-panel').innerText.includes('Recovered child prompt') && !sideFixture.state.promptSubmits`);
  await sideDraft('draft before invalid snapshot');
  await run(`sideFixture.emit({ type: 'side_chat_snapshot', side_id: '${selected}', events_json: ['{'] })`);
  await delay(100);
  await check(`${theme}: invalid recovery preserves the draft and existing rows`,
    `document.querySelector('.side-chat-panel .beta-rich-prompt').textContent === 'draft before invalid snapshot' && document.querySelector('.side-chat-panel').innerText.includes('Recovered child prompt') && !sideFixture.state.promptSubmits`);

 }
} catch (error) { errors.push(String(error)); }
writeFileSync(join(output, 'checks.json'), JSON.stringify({ checks, errors }, null, 2));
window.destroy(); app.exit(errors.length || checks.some((check) => !check.passed) ? 1 : 0);
}
main().catch(error => { console.error(error); app.exit(1); });
