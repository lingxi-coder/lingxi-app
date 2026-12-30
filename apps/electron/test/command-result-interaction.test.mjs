import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('command result popover anchors above the composer without blocking input or outside actions', async () => {
  const result = await runRendererFixture('command-result');
  assert.deepEqual(Object.keys(result.sessions).sort(), ['api_key', 'oauth']);
  for (const [kind, session] of Object.entries(result.sessions)) {
    assert.equal(session.selected, 'Usage');
    assert.match(session.usage, /Input tokens[\s\S]+1,500/);
    assert.match(session.usage, /Output tokens[\s\S]+120/);
    assert.equal(session.queried, kind === 'oauth' ? 'only-this-account' : null);
    assert.equal(session.usage.includes('Weekly limit'), kind === 'oauth');
    assert.equal(session.weekRequests, kind === 'oauth' ? 2 : 0);
    if (kind === 'oauth') {
      assert.match(session.usage, /42% used/);
      assert.match(session.expired, /Awaiting updated limit/);
      assert.match(session.reconnect, /Reconnect required/);
    }
    assert.match(session.context, /65%/);
    assert.equal(session.contextRequestsBeforeTab, 0);
    assert.equal(session.contextRequests, kind === 'oauth' ? 1 : 0);
    assert.deepEqual(session.contextRevision, kind === 'oauth' ? {
      sessionId: '3e2a5b80-2281-43f1-8209-01c40d348611',
      model: 'example-model', profile: 'example', contentRevision: 'fixture-v2',
    } : null);
    assert.match(session.info, /Session report/);
    assert.match(session.info, /API backend[\s\S]*Responses/);
    assert.match(session.info, /Turns[\s\S]*5/);
    assert.match(session.info, /3e2a5b80-2281-43f1-8209-01c40d348611/);
    assert.equal(session.focus, 'prompt');
    assert.equal(session.overflow, false);
  }
  for (const viewport of [result.desktop, result.narrow]) {
    assert.equal(viewport.open, true);
    assert.equal(viewport.overflow, false);
    assert.equal(viewport.truncated, false);
    assert.equal(viewport.focus, 'open');
    assert.equal(viewport.nonModal, true);
    assert.equal(viewport.anchored, true);
    assert.equal(viewport.inputAvailable, true);
    assert.match(viewport.text, /947 lines added/);
    assert.match(viewport.text, /284 lines removed/);
    assert.match(viewport.text, /2.7m cache read/);
    assert.match(viewport.text, /A future metric without a colon/);
    assert.match(viewport.text, /very-long-provider-model-name-over-32-characters/);
  }
  assert.deepEqual(result.dismissed, { closed: true, focus: 'prompt' });
  assert.equal(result.buttonClosed, true);
  assert.deepEqual(result.outside, { closed: true, focus: 'outside', acted: true });
});
