import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('real Electron compaction keeps one minimal row through engine phases and completion', async () => {
  const result = await runRendererFixture('compact-progress');
  for (const phase of ['preparing', 'summarizing', 'restoring']) {
    const progress = result[phase];
    assert.equal(progress.rowCount, 1, `${phase} must reuse one progress row`);
    assert.equal(progress.progressCount, 0);
    assert.equal(progress.valueNow, null);
    assert.match(progress.elapsed, /^\d+s$/);
    assert.equal(progress.animation, 'text-sweep');
    assert.equal(progress.animationIterations, 'infinite');
    assert.equal(progress.title, {
      preparing: 'Preparing compaction', summarizing: 'Summarizing conversation', restoring: 'Restoring context',
    }[phase]);
    assert.equal(progress.id, result.preparing.id);
    assert.equal(progress.item.status, 'running');
  }
  assert.equal(result.aged.title, 'Restoring context');
  assert.match(result.aged.elapsed, /^1m 3\ds$/);
  assert.notEqual(result.ticked.elapsed, result.aged.elapsed);
  assert.equal(result.remounted.title, 'Restoring context');
  assert.equal(result.remounted.item.startedAt, result.aged.item.startedAt);
  assert.equal(result.aged.item.phaseStartedAt, result.remounted.item.phaseStartedAt);
  assert.equal(result.complete.progressCount, 0);
  assert.equal(result.complete.title, 'Context automatically compacted');
  assert.equal(result.complete.elapsed, null);
  assert.equal(result.complete.animation, 'none');
  assert.doesNotMatch(result.complete.text, /%|\d+s|saved/);
  assert.equal(result.complete.rowCount, 1);
  assert.equal(result.complete.id, result.preparing.id);
  assert.doesNotMatch(result.complete.text, /0 → 0|0 B saved/);
  assert.equal(result.summary.rowCount, 1);
  assert.equal(result.summary.title, 'Context automatically compacted');
  assert.equal(result.summary.id, result.preparing.id);
  assert.doesNotMatch(result.summary.text, /42 → 7|38 KB|saved/);
  assert.equal(result.summary.summaries.length, 1);
  assert.equal(result.summary.summaries[0].content, 'Preserved the actual conversation context.');
  assert.equal(result.summary.layout.compact.left, result.summary.layout.agent.left, 'compact and subagent rows share the conversation rail');
  assert.equal(result.summary.layout.compactIcon.left, result.summary.layout.agentIcon.left, 'compact and subagent icons share the conversation rail');
  for (const status of ['cancelled', 'error', 'skipped']) {
    assert.equal(result[status].rowCount, 1);
    assert.equal(result[status].progressCount, 0);
    assert.equal(result[status].id, result[status].startedId);
    assert.equal(result[status].item.status, status);
  }
  assert.equal(result.cancelled.title, 'Compaction cancelled');
  assert.match(result.error.text, /Summarizer disconnected/);
});
