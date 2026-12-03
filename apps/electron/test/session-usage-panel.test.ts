import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createUsageContextReader, parseSessionUsage, scheduleQuotaExpiry, SessionUsage,
} from '../src/renderer/components/SessionUsage';
import type { SessionUsageRevision } from '@lingxi/bridge-client';

(globalThis as { React?: typeof React }).React = React;

const revision = { sessionId: 'conversation-a', model: 'test-model', profile: null, contentRevision: 'first' };
const context = { used: 40, capacity: 100, categories: [{ kind: 'private-context-category', tokens: 40 }] };
const summary = {
  schema: 'lingxi.session-usage.v1', sessionId: revision.sessionId, model: revision.model,
  profile: null, cwd: '/workspace', messages: 1, input: 12, output: 4, cacheRead: 0, cacheWrite: 0,
  reasoning: 0, calls: 1, apiSeconds: 1, costUsd: 0, incompletePricing: false, account: null,
};

test('usage accepts revision-backed and legacy inline reports without formatting inactive tab contents', () => {
  for (const report of [{ ...summary, contextRevision: revision }, { ...summary, context }]) {
    const parsed = parseSessionUsage(JSON.stringify(report));
    assert.ok(parsed);
    const html = renderToStaticMarkup(React.createElement(SessionUsage, { report: parsed }));
    assert.match(html, /aria-selected="true"[^>]*>Usage</);
    assert.doesNotMatch(html, /private-context-category|test-model/);
  }
  for (const override of [{ model: 'other' }, { sessionId: 'other' }, { profile: 'other' }, { contentRevision: '' }]) {
    assert.equal(parseSessionUsage(JSON.stringify({ ...summary, contextRevision: { ...revision, ...override } })), null);
  }
  assert.equal(parseSessionUsage(JSON.stringify({ ...summary, sessionId: 'sess:' + summary.sessionId, context }))?.sessionId, summary.sessionId);
  assert.equal(parseSessionUsage('Total cost: $0.01'), null);
  assert.equal(parseSessionUsage('{bad json'), null);
});

test('Context reads begin on the Context tab, share a read within the report, and reject another session', async () => {
  const calls: SessionUsageRevision[] = [];
  const load = async (request: SessionUsageRevision) => { calls.push(request); return context; };
  const report = { ...summary, contextRevision: revision };
  const read = createUsageContextReader(report, revision.sessionId, load);
  assert.equal(read('usage'), undefined);
  assert.equal(read('info'), undefined);
  assert.equal(createUsageContextReader(report, 'another-session', load)('context'), undefined);
  assert.equal(createUsageContextReader(summary, revision.sessionId, load)('context'), undefined);
  assert.equal(calls.length, 0);
  const first = read('context');
  assert.equal(read('context'), first);
  assert.deepEqual(await first, context);
  assert.equal(read('info'), undefined);
  assert.equal(read('context'), first);
  assert.deepEqual(calls, [revision]);
  assert.equal(calls[0], revision);
});

test('a failed Context read can retry the same revision', async () => {
  let attempts = 0;
  const load = async () => {
    if (++attempts === 1) throw new Error('bridge disconnected');
    return context;
  };
  const read = createUsageContextReader({ ...summary, contextRevision: revision }, revision.sessionId, load);
  assert.equal(await read('context'), null);
  assert.equal(await read('context'), context);
  assert.equal(attempts, 2);
});

test('a fresh report reads current tool context even when the transcript revision is identical', async () => {
  const firstReport = { ...summary, contextRevision: { ...revision } };
  const nextReport = { ...summary, contextRevision: { ...revision } };
  let toolTokens = 4;
  let reads = 0;
  const load = async () => {
    reads++;
    return { ...context, categories: [{ kind: 'system_tools', tokens: toolTokens }] };
  };
  const firstRead = createUsageContextReader(firstReport, firstReport.sessionId, load);
  const first = await firstRead('context');
  assert.equal(first?.categories[0]?.tokens, 4);
  toolTokens = 19;
  const nextRead = createUsageContextReader(nextReport, nextReport.sessionId, load);
  assert.equal(nextRead('usage'), undefined);
  assert.equal(reads, 1);
  const updated = await nextRead('context');
  assert.equal(updated?.categories[0]?.tokens, 19);
  assert.equal(await firstRead('context'), first);
  assert.equal(await nextRead('context'), updated);
  assert.equal(reads, 2);
});

test('an open weekly quota expires at the reset deadline and cancels the timer on close', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  let expirations = 0;
  const expire = () => { expirations++; };
  const cancel = scheduleQuotaExpiry(1_100, expire);
  cancel();
  scheduleQuotaExpiry(1_125, expire);
  t.mock.timers.tick(124);
  assert.equal(expirations, 0);
  t.mock.timers.tick(1);
  assert.equal(expirations, 1);
  scheduleQuotaExpiry(1_100, expire);
  assert.equal(expirations, 2);
});
