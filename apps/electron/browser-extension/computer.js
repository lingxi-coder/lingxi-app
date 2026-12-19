// The model's frame is always the full CSS viewport, even for a scaled image.
// Recheck ownership and origin between effects; releases must also run on abort.
const clicks = new Map([['left_click', 1], ['right_click', 1], ['double_click', 2], ['triple_click', 3]]);

function point(coordinate, frame) {
  if (!Array.isArray(coordinate) || coordinate.length !== 2 || !coordinate.every(Number.isFinite)) {
    throw new Error('Two finite viewport coordinates are required');
  }
  const [x,y] = coordinate;
  if (x < frame.offsetX || x >= frame.offsetX + frame.width || y < frame.offsetY || y >= frame.offsetY + frame.height) {
    throw new Error('Point outside the current viewport');
  }
  return { x,y };
}

async function capture(input, tabData, { viewport, sameViewport, sendCommand }) {
  if (input.save_to_disk) throw new Error('Saving browser screenshots to disk is not available');
  const scale = input.scale === undefined ? 1 : input.scale;
  if (!Number.isFinite(scale) || scale < 0.1 || scale > 1) throw new Error('Screenshot scale must be between 0.1 and 1');
  const full = await viewport();
  const clip = { ...full };
  if (input.operation === 'zoom') {
    const region = input.region;
    if (!Array.isArray(region) || region.length !== 4 || !region.every(Number.isFinite)) throw new Error('Zoom requires four coordinates');
    const [x0,y0,x1,y1] = region;
    if (x0 < full.offsetX || y0 < full.offsetY || x1 > full.offsetX + full.width || y1 > full.offsetY + full.height || x1 <= x0 || y1 <= y0) {
      throw new Error('Zoom region must be inside the current viewport');
    }
    Object.assign(clip, { width:x1-x0, height:y1-y0, offsetX:x0, offsetY:y0,
      pageX:full.pageX + x0 - full.offsetX, pageY:full.pageY + y0 - full.offsetY });
  }
  const { data } = await sendCommand('Page.captureScreenshot', {
    format:'png', captureBeyondViewport:false,
    clip:{ x:clip.pageX, y:clip.pageY, width:clip.width, height:clip.height, scale },
  });
  if (!sameViewport(full,await viewport())) throw new Error('Browser viewport changed during capture. Take a fresh screenshot.');
  tabData.lastViewport = full;
  return { image:{ data,mimeType:'image/png' },viewport:clip,tabId:input.tabId };
}

async function keySequence(input, { sendCommand, release, verify, keyDescription }) {
  const repeat = input.repeat === undefined ? 1 : input.repeat;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) throw new Error('Key repeat must be an integer between 1 and 100');
  if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('Key text is required');
  const chords = input.text.trim().split(/\s+/);
  if (chords.length * repeat > 256) throw new Error('Key sequence exceeds the input limit');
  // Validate the whole sequence before emitting its first keystroke.
  const keys = chords.map(keyDescription);
  for (let index = 0; index < repeat; index++) {
    for (const key of keys) {
      await verify();
      await sendCommand('Input.dispatchKeyEvent', { type:'keyDown',...key });
      try { await verify(); } finally { await release('Input.dispatchKeyEvent', { type:'keyUp',...key }); }
    }
  }
}

export async function computerAction(input, tabData, tools) {
  const { operation } = input;
  const { viewport, sameViewport, sendCommand, release, verify, page } = tools;
  if (operation === 'screenshot' || operation === 'zoom') return capture(input, tabData, tools);
  if (operation === 'wait') {
    if (!Number.isFinite(input.duration) || input.duration < 0 || input.duration > 10) throw new Error('Wait duration must be between 0 and 10 seconds');
    await new Promise(resolve => setTimeout(resolve, input.duration * 1000));
    return { ok:true };
  }
  if (operation === 'type') {
    if (typeof input.text !== 'string' || input.text.length > 65536) throw new Error('Text is missing or exceeds the browser input limit');
    await sendCommand('Input.insertText', { text:input.text });
    return { ok:true };
  }
  if (operation === 'key') {
    await keySequence(input, tools);
    return { ok:true };
  }
  if (operation === 'scroll_to') {
    const result = await page();
    tabData.lastViewport = undefined;
    return result;
  }
  if (!clicks.has(operation) && !['hover', 'scroll', 'left_click_drag'].includes(operation)) throw new Error('Unknown computer action');
  if (input.modifiers) throw new Error('Modifier clicks can open unowned tabs or initiate downloads and are unavailable');
  const byRef = input.ref !== undefined;
  if (byRef && (input.coordinate !== undefined || (!clicks.has(operation) && operation !== 'hover'))) {
    throw new Error('Use a reference only in place of click or hover coordinates');
  }
  const coordinate = byRef ? (await page()).coordinate : input.coordinate;
  const frame = await viewport();
  if (!byRef && tabData.lastViewport && !sameViewport(tabData.lastViewport,frame)) throw new Error('Browser viewport changed. Take a fresh screenshot.');
  const end = point(coordinate, frame);
  const drag = operation === 'left_click_drag';
  const start = drag ? point(input.start_coordinate, frame) : end;
  const method = 'Input.dispatchMouseEvent';
  await verify();
  if (operation === 'scroll') {
    const amount = input.scroll_amount === undefined ? 3 : input.scroll_amount;
    const direction = input.scroll_direction;
    if (!Number.isFinite(amount) || amount < 1 || amount > 10 || !['left','right','up','down'].includes(direction)) {
      throw new Error('Scroll requires a direction and 1 to 10 wheel ticks');
    }
    const delta = amount * (direction === 'up' || direction === 'left' ? -100 : 100);
    const horizontal = direction === 'left' || direction === 'right';
    await sendCommand(method, { type:'mouseWheel',...end,deltaX:horizontal ? delta : 0,deltaY:horizontal ? 0 : delta });
    tabData.lastViewport = undefined;
    return { ok:true };
  }
  await sendCommand(method, { type:'mouseMoved',...start });
  if (operation === 'hover') return { ok:true };
  const button = operation === 'right_click' ? 'right' : 'left';
  const count = drag ? 1 : clicks.get(operation);
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    await verify();
    await sendCommand(method, { type:'mousePressed',...start,button,clickCount });
    let last = start;
    try {
      if (drag) {
        await verify();
        await sendCommand(method, { type:'mouseMoved',...end,button,buttons:1 });
        last = end;
      }
    } finally {
      await release(method, { type:'mouseReleased',...last,button,clickCount });
    }
  }
  return { ok:true };
}
