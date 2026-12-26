import { setTimeout as delay } from 'node:timers/promises';
import { settleFixtureAnimations, waitForFixture } from './electron-test-environment.mjs';

export async function waitForAccountDrop(contents) {
  // The drop animation retains a cloned account after isDragging clears.
  await waitForFixture(contents, '!document.querySelector(".pa-account[data-dragging=true], .pa-list [data-dnd-placeholder]")');
}

// Exercise the real pointer sensor, including hit testing and the activation distance.
export async function dragAccount(contents, from, to, selector = 'button.pa-rank', edge = false, beforeRelease) {
  await settleFixtureAnimations(contents, '.pa-list');
  const [start, end] = await contents.executeJavaScript(`[${from}, ${to}].map(index => {
    const element = document.querySelectorAll(${JSON.stringify(selector)})[index];
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  })`);
  if (edge === 'bottom') end.y = await contents.executeJavaScript('Math.round(document.querySelector(".pa-list").getBoundingClientRect().bottom) + 18');
  else if (edge) end.y = await contents.executeJavaScript('Math.round(document.querySelector(".pa-list").getBoundingClientRect().top) - 18');
  const mouse = (type, y) => contents.sendInputEvent({
    type, x: start.x, y, button: 'left', clickCount: 1,
    modifiers: type === 'mouseMove' ? ['leftButtonDown'] : [],
  });
  mouse('mouseDown', start.y);
  try {
    for (let step = 1; step <= 12; step++) {
      mouse('mouseMove', Math.round(start.y + (end.y - start.y) * step / 12));
      await delay(20);
    }
    await waitForFixture(contents, 'Boolean(document.querySelector(".pa-account[data-dragging=true]"))');
    await beforeRelease?.();
  } finally {
    mouse('mouseUp', end.y);
  }
  await waitForAccountDrop(contents);
}
