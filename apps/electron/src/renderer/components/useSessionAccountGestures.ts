import { useLayoutEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

// Keep the choice and its trailing action on the same track. Re-grabbing a
// settling row starts from the last painted position, even mid-reversal.
function swipeTrack(strip: HTMLElement) {
  const action = strip.querySelector<HTMLElement>('.session-account-remove')!;
  const width = action.offsetWidth;
  let offset = 0;
  let frame = 0;
  function paint(value: number) {
    offset = clamp(value, 0, width);
    strip.style.setProperty('--account-slide', -offset + 'px');
  }
  function stop() { cancelAnimationFrame(frame); }
  function settle(open: boolean, velocity = 0) {
    stop();
    const target = open ? width : 0;
    if (reduceMotion() || offset === target) return paint(target);
    const start = performance.now();
    const distance = offset - target;
    // Critically damped spring with initial velocity in CSS pixels/ms.
    const tick = (now: number) => {
      const t = Math.max(0, now - start);
      const remaining = (distance + (velocity + .027 * distance) * t) * Math.exp(-.027 * t);
      if (Math.abs(remaining) < .2 || t > 400) return paint(target);
      paint(target + remaining);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }
  return { strip, width, get offset() { return offset; }, paint, settle, stop };
}

// The DOM stays in its original order until release, so pointer capture and
// hit testing don't depend on the animated positions of neighbouring rows.
function liftRow(button: HTMLElement, startY: number) {
  const row = button.closest<HTMLElement>('.session-account-row')!;
  const list = row.closest<HTMLElement>('.session-provider-list')!;
  const rows = [...list.querySelectorAll<HTMLElement>('[data-order-index]')];
  const from = Number(row.dataset.orderIndex);
  const grab = startY - row.getBoundingClientRect().top;
  let to = from;
  let y = startY;
  let frame = 0;
  row.dataset.dragging = 'true';
  row.getAnimations().forEach(animation => animation.cancel());

  function update(clientY: number) {
    y = clientY;
    cancelAnimationFrame(frame);
    const bounds = list.getBoundingClientRect();
    const first = rows[0], last = rows[rows.length - 1];
    const top = y - bounds.top + list.scrollTop - grab;
    const height = row.offsetHeight;
    const limit = last.offsetTop + last.offsetHeight - height;
    const next = clamp(top, first.offsetTop, limit);
    row.style.transform = 'translateY(' + (next - row.offsetTop) + 'px)';
    let target = from;
    for (const sibling of rows) {
      const index = Number(sibling.dataset.orderIndex);
      const middle = sibling.offsetTop + sibling.offsetHeight / 2;
      if (index < from && next < middle) target = Math.min(target, index);
      if (index > from && next + height > middle) target = Math.max(target, index);
    }
    if (target !== to) {
      to = target;
      for (const sibling of rows) {
        const index = Number(sibling.dataset.orderIndex);
        if (index === from) continue;
        const shift = index > from && index <= to ? -height : index < from && index >= to ? height : 0;
        sibling.style.transform = shift ? 'translateY(' + shift + 'px)' : '';
      }
    }
    const edge = y < bounds.top + 28 ? y - bounds.top - 28 : Math.max(0, y - bounds.bottom + 28);
    if (edge && (edge < 0 ? next > first.offsetTop : next < limit)) {
      frame = requestAnimationFrame(() => {
        const before = list.scrollTop;
        list.scrollTop += clamp(edge / 3, -12, 12);
        if (before !== list.scrollTop) update(y);
      });
    }
  }
  update(y);
  return {
    update,
    finish(commit?: (from: number, to: number) => void) {
      cancelAnimationFrame(frame);
      // Let the reorder animation sample the live positions before clearing.
      const dropped = commit && from !== to;
      if (dropped) commit(from, to);
      const returning = !dropped && !reduceMotion()
        ? rows.map(sibling => getComputedStyle(sibling).transform) : [];
      delete row.dataset.dragging;
      rows.forEach((sibling, i) => {
        sibling.style.transform = '';
        const transform = returning[i];
        if (transform && transform !== 'none') sibling.animate([{ transform }, { transform: 'none' }],
          { duration: 220, easing: 'cubic-bezier(.2,.8,.25,1)' });
      });
    },
  };
}

type Press = {
  button: HTMLButtonElement; id: number; x: number; y: number; time: number;
  timer?: number; drag?: ReturnType<typeof liftRow>; swipe?: { start: number; last: number; velocity: number };
};

export function useSessionAccountGestures(context: string, locked: boolean, move: (from: number, to: number) => void) {
  const list = useRef<HTMLDivElement>(null);
  const press = useRef<Press>();
  const track = useRef<ReturnType<typeof swipeTrack>>();
  const tracks = useRef(new Map<HTMLElement, ReturnType<typeof swipeTrack>>());
  const wheelTimer = useRef<number>();
  const suppressClick = useRef(false);
  const [revealed, setRevealed] = useState<string>();
  const [expanded, setExpanded] = useState<string>();

  function dismissSwipe() {
    clearTimeout(wheelTimer.current);
    wheelTimer.current = undefined;
    track.current?.settle(false);
    setRevealed(undefined);
  }

  function startSwipe(strip: HTMLElement) {
    clearTimeout(wheelTimer.current);
    wheelTimer.current = undefined;
    setExpanded(undefined);
    setRevealed(undefined);
    if (track.current?.strip !== strip) {
      track.current?.settle(false);
      track.current = tracks.current.get(strip) ?? swipeTrack(strip);
      tracks.current.set(strip, track.current);
    }
    track.current.stop();
    return track.current;
  }

  function settleSwipe(id: string, velocity = 0) {
    const current = track.current!;
    const open = current.offset + velocity * 85 >= current.width * .45;
    current.settle(open, velocity);
    setRevealed(open ? id : undefined);
  }

  function finish(commit: boolean, time = 0) {
    const active = press.current;
    if (!active) return;
    press.current = undefined;
    clearTimeout(active.timer);
    if (active.drag) active.drag.finish(commit ? move : undefined);
    if (active.swipe) {
      if (commit) settleSwipe(active.button.id, time - active.time < 85 ? active.swipe.velocity : 0);
      else dismissSwipe();
    }
    if (active.button.hasPointerCapture(active.id)) active.button.releasePointerCapture(active.id);
  }

  useLayoutEffect(() => {
    setExpanded(undefined);
    setRevealed(undefined);
    const element = list.current;
    if (!element) return;
    // Preserve native vertical scrolling until a long press lifts the row.
    // React's passive touch handlers can't claim the first move after a hold.
    const touchMove = (event: TouchEvent) => {
      if (press.current?.drag && event.cancelable) event.preventDefault();
    };
    element.addEventListener('touchmove', touchMove, { passive: false });
    const blur = () => finish(false);
    window.addEventListener('blur', blur);
    return () => {
      element.removeEventListener('touchmove', touchMove);
      window.removeEventListener('blur', blur);
      finish(false);
      clearTimeout(wheelTimer.current);
      wheelTimer.current = undefined;
      for (const motion of tracks.current.values()) {
        motion.stop();
        motion.paint(0);
      }
      tracks.current.clear();
      track.current = undefined;
    };
  }, [context]);

  function onPointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary || press.current) return;
    suppressClick.current = false;
    const button = event.currentTarget;
    const active: Press = { button, id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
    press.current = active;
    button.setPointerCapture(active.id);
    if (button.dataset.sortable) {
      active.timer = window.setTimeout(() => {
        dismissSwipe();
        suppressClick.current = true;
        active.drag = liftRow(button, active.y);
      }, 300);
    }
  }

  function onPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const active = press.current;
    if (!active || event.pointerId !== active.id) return;
    if (active.drag) return active.drag.update(event.clientY);
    const dx = active.x - event.clientX, dy = event.clientY - active.y;
    if (!active.swipe) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
      clearTimeout(active.timer);
      suppressClick.current = true;
      if (Math.abs(dy) >= Math.abs(dx)) {
        if (event.pointerType === 'mouse' && active.button.dataset.sortable) {
          dismissSwipe();
          active.drag = liftRow(active.button, active.y);
          active.drag.update(event.clientY);
        } else finish(false);
        return;
      }
      if (locked || (dx < 0 && !track.current?.offset)) return finish(false);
      const current = startSwipe(active.button.parentElement!);
      active.swipe = { start: current.offset, last: 0, velocity: 0 };
    }
    const swipe = active.swipe;
    const speed = (dx - swipe.last) / Math.max(8, event.timeStamp - active.time);
    swipe.velocity = clamp(.4 * swipe.velocity + .6 * speed, -1, 1);
    swipe.last = dx;
    active.time = event.timeStamp;
    track.current!.paint(swipe.start + dx);
  }

  function onWheel(event: WheelEvent<HTMLDivElement>) {
    if (locked || press.current || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    const strip = event.currentTarget;
    if (!track.current?.offset && (event.deltaX <= 0 || (expanded && event.deltaX < 3))) return;
    const current = startSwipe(strip);
    current.paint(current.offset + event.deltaX * (event.deltaMode === 1 ? 16 : 1));
    wheelTimer.current = window.setTimeout(() => {
      wheelTimer.current = undefined;
      settleSwipe(strip.querySelector('button')!.id);
    }, 90);
  }

  function dismiss() {
    if (press.current) {
      suppressClick.current = true;
      finish(false);
    } else if (revealed || wheelTimer.current) dismissSwipe();
    else if (expanded) setExpanded(undefined);
    else return false;
    return true;
  }

  function toggle(id: string, detail: number) {
    if (detail && suppressClick.current) return;
    if (revealed || wheelTimer.current) return dismissSwipe();
    setExpanded(previous => previous === id ? undefined : id);
  }

  function cancel(event: PointerEvent) {
    if (event.pointerId === press.current?.id) finish(false);
  }
  return {
    list, expanded, revealed, dismiss, toggle, onWheel,
    reveal(button: HTMLButtonElement) {
      startSwipe(button.parentElement!).settle(true);
      setRevealed(button.id);
    },
    pointerHandlers: {
      onPointerDown, onPointerMove, onPointerCancel: cancel, onLostPointerCapture: cancel,
      onPointerUp(event: PointerEvent) {
        if (event.pointerId === press.current?.id) finish(true, event.timeStamp);
      },
    },
  };
}
