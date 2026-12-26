import assert from 'node:assert/strict';
import test from 'node:test';
import { observeTranscript, VisibleReadFrontier } from '../../../packages/inbox/visibility';

test('sparse exposures preserve unread gaps across page restores, repeats and a manual reset', () => {
  const writes: number[][] = [];
  const frontier = new VisibleReadFrontier(0, 3, (...args) => writes.push(args));
  const seen = Array.from({ length: 500 }, (_, i) => (i + 1) * 2);
  frontier.confirm(seen);
  frontier.restore([[204, 209], [198, 202], [201, 204]]);
  frontier.confirm(seen);
  const known = new Set(seen);
  for (let i = 1; i <= 1002; i++) {
    assert.equal(frontier.needs(i), !(known.has(i) || (i >= 198 && i <= 209)), String(i));
  }
  for (const seq of [0, -1, NaN, 3.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(frontier.needs(seq), false);
  assert.equal(writes.length, 0);
  frontier.advance(196);
  frontier.confirm([197]);
  assert.deepEqual(writes, [[210, 3]]);
  frontier.setSkippable([211, 213, 217]);
  frontier.close();
  assert.deepEqual(writes, [[210, 3], [214, 3]], 'an unloaded row still blocks the cursor');
  assert.equal(frontier.needs(215), false);
  const reset = new VisibleReadFrontier(0, 4, (...args) => writes.push(args));
  assert.equal(reset.needs(200), true);
  reset.close();
});

test('transcript dwell remeasures 16px on scroll and resize, with exact IDs before the read frontier', context => {
  type Row = { nodeType: 1; dataset: DOMStringMap; pixels: number; matches(): boolean; querySelectorAll(): Row[] };
  let time = 0, nextFrame = 0, inert = false, focused = true, modal = false;
  const frames = new Map<number, FrameRequestCallback>();
  const document = new EventTarget();
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame(id: number) { frames.delete(id); },
  });
  let resize = () => {};
  const row = (id: string, seq: number, pixels: number, notificationCandidate: boolean): Row => ({
    nodeType: 1,
    dataset: { messageId: id, messageSeq: String(seq), notificationCandidate: String(notificationCandidate) },
    pixels,
    matches() { return this.dataset.messageSeq !== undefined; },
    querySelectorAll: () => [],
  });
  const human = row('human', 1, 5, true);
  const bot = row('bot', 2, 0, false);
  const reply = row('reply', 3, 0, true);
  const own = row('own', 4, 0, false);
  const rows = [human, bot, reply, own];
  let rootScans = 0;
  const root = Object.assign(new EventTarget(), {
    parentElement: null,
    children: [],
    contains: (node: Row) => rows.includes(node),
    querySelectorAll: () => { rootScans++; return rows; },
    closest: () => inert ? root : null,
  });
  const sampled: Row[] = [];
  const unobserved: Row[] = [];
  let sample = (_nodes?: Row[]) => {};
  class Observer {
    private pending = new Set<Row>();
    constructor(callback: IntersectionObserverCallback) {
      sample = (nodes = [...this.pending]) => callback(nodes.map(node => {
        this.pending.delete(node);
        return {
          target: node,
          isIntersecting: node.pixels > 0,
          intersectionRect: { width: 40, height: node.pixels },
          boundingClientRect: { height: 400 },
        } as unknown as IntersectionObserverEntry;
      }), this as unknown as IntersectionObserver);
    }
    observe(node: Row) { this.pending.add(node); sampled.push(node); }
    unobserve(node: Row) { this.pending.delete(node); unobserved.push(node); }
    disconnect() { this.pending.clear(); }
    takeRecords() { return []; }
  }
  class Resize {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  let modalChanged = () => {};
  let transcriptChanged = (_records: MutationRecord[]) => {};
  class Mutations {
    constructor(private changed: MutationCallback) {}
    observe(target: EventTarget) {
      if (target === document) modalChanged = () => this.changed([
        { type: 'attributes', attributeName: 'open', target: { localName: 'dialog' } } as unknown as MutationRecord,
      ], this as unknown as MutationObserver);
      else transcriptChanged = records => this.changed(records, this as unknown as MutationObserver);
    }
    disconnect() {}
  }
  const globals = {
    document: Object.assign(document, {
      visibilityState: 'visible', hasFocus: () => focused,
      querySelectorAll: (selector: string) => selector === 'dialog:modal' && modal ? [{ contains: () => false }] : [],
    }),
    window,
    performance: { now: () => time },
    IntersectionObserver: Observer,
    ResizeObserver: Resize,
    MutationObserver: Mutations,
  };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  context.after(() => {
    for (const [key, desc] of descriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const render = () => {
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      callback(time);
    }
    sample();
  };
  const advance = (ms: number) => { time += ms; context.mock.timers.tick(ms); };
  const events: Array<string | number> = [];
  const frontier = new VisibleReadFrontier(0, 0, through => events.push(through), () => time);
  let focusChanged = () => {};
  const stop = observeTranscript(root as unknown as HTMLElement, frontier, {
    isNotificationCandidate: node => node.dataset.notificationCandidate === 'true',
    onViewedMessages: ids => events.push(...ids),
    onRecheck: callback => { focusChanged = callback; return () => {}; },
  });
  try {
    render();
    sampled.length = 0;
    human.pixels = 30;
    root.dispatchEvent(new Event('scroll'));
    root.dispatchEvent(new Event('scroll'));
    assert.equal(frames.size, 1);
    render();
    assert.deepEqual(sampled, [human]);
    advance(200);
    human.pixels = 5;
    root.dispatchEvent(new Event('scroll'));
    render();
    advance(200);
    render();
    assert.deepEqual(events, []);

    human.pixels = 30;
    resize();
    render();
    advance(150);
    reply.pixels = 30;
    sample([reply]);
    advance(150);
    render();
    assert.deepEqual(events, ['human', 1]);
    advance(150);
    render();
    assert.deepEqual(events, ['human', 1, 'reply'], 'a seen reply does not advance past an unseen Bot row');

    bot.pixels = own.pixels = 30;
    sample([bot, own]);
    advance(200);
    inert = true;
    focusChanged();
    sampled.length = 0;
    root.dispatchEvent(new Event('scroll'));
    advance(300);
    render();
    assert.deepEqual(sampled, []);
    assert.deepEqual(events, ['human', 1, 'reply']);
    inert = false;
    focused = false;
    window.dispatchEvent(new Event('blur'));
    advance(300);
    render();
    assert.deepEqual(sampled, []);
    focused = true;
    window.dispatchEvent(new Event('focus'));
    render();
    advance(200);
    modal = true;
    modalChanged();
    advance(400);
    render();
    assert.deepEqual(events, ['human', 1, 'reply'], 'native modal blocks the transcript without explicit inert');
    modal = false;
    modalChanged();
    render();
    advance(299);
    render();
    assert.deepEqual(events, ['human', 1, 'reply']);
    advance(1);
    render();
    assert.deepEqual(events, ['human', 1, 'reply', 4]);

    const childMutation = (addedNodes: unknown[], removedNodes: unknown[] = []) =>
      ({ type: 'childList', addedNodes, removedNodes } as unknown as MutationRecord);
    const attributeMutation = (target: Row) =>
      ({ type: 'attributes', attributeName: 'data-message-seq', target } as unknown as MutationRecord);
    const later = row('later', 5, 0, true);
    const wrapper = { nodeType: 1, matches: () => false, querySelectorAll: () => [later] };
    rows.push(later);
    sampled.length = 0;
    transcriptChanged([childMutation([wrapper])]);
    assert.deepEqual(sampled, [later], 'observe the matching row inside the added subtree');
    delete later.dataset.messageSeq;
    unobserved.length = 0;
    transcriptChanged([attributeMutation(later)]);
    assert.deepEqual(unobserved, [later], 'removing an observed cursor attribute unregisters the row');
    later.dataset.messageSeq = '5';
    transcriptChanged([attributeMutation(later)]);
    assert.equal(sampled.at(-1), later);
    sampled.length = 0;
    unobserved.length = 0;
    transcriptChanged([childMutation([], [wrapper]), childMutation([wrapper]), childMutation([{ nodeType: 3 }])]);
    assert.deepEqual(sampled, [], 'moving a row within the transcript keeps the current observation');
    assert.deepEqual(unobserved, []);
    rows.pop();
    transcriptChanged([childMutation([], [wrapper])]);
    assert.deepEqual(unobserved, [later], 'detaching a subtree unregisters its matching rows');
    assert.equal(rootScans, 1, 'incremental changes never rescan all transcript rows');
  } finally { stop(); }
});

test('an invalid synchronized read cursor cannot emit a Messages write', () => {
  const commits: number[] = [];
  const frontier = new VisibleReadFrontier(0, 0, through => commits.push(through));
  frontier.advance(Number.NaN);
  frontier.confirm([1]);
  frontier.close();
  assert.deepEqual(commits, [1]);
});
