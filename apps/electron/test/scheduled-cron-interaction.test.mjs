import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('scheduled tasks create, edit, retain failed edits, delete, and refresh through the backend', async () => {
  const result = await runRendererFixture('scheduled-cron', {
    timeoutMs: 45_000,
    optimizeEntry: true,
    dedupe: ['react', 'react-dom', 'qrcode-generator'],
  });
  assert.equal(result.dirtyPollRequests, 0);
  assert.equal(result.pollUpdated, true);
  assert.deepEqual(result.copyDraft, {mode: 'new_session', projectEditable: true});
  assert.equal(result.copied.jobs.length, 2);
  assert.equal(result.copied.jobs[1].automation.ownedSessionId, undefined);
  assert.equal(result.copied.jobs[1].automation.runs, undefined);
  assert.deepEqual(result.narrow, {listHidden: true, overflow: false});
  assert.deepEqual(result.duringMutation, ['update'], 'navigation must not race an in-flight mutation with stale list data');
  assert.equal(result.created.jobs.length, 1);
  assert.equal(result.created.jobs[0].cron, '25 18 * * 5');
  assert.equal(result.created.jobs[0].expires_at, result.picker.expectedExpiry);
  assert.equal(result.picker.invalidHourBlocked, true);
  assert.equal(result.picker.doneFocus, 'At');
  assert.equal(result.picker.timeDescription, '18:25');
  assert.equal(result.picker.calendarTabStops, 1);
  assert.equal(result.picker.escapeFocus, 'At');
  assert.equal(result.picker.monthRollover, true);
  assert.equal(result.picker.previousMonth, true);
  assert.equal(result.picker.calendarFocus, true);
  assert.equal(result.picker.narrowFits, true);
  assert.equal(result.picker.enterCloses, true);
  assert.equal(result.created.jobs[0].durable, true);
  assert.match(result.created.jobs[0].prompt, /Weekly finances update/);
  assert.equal(result.configured.jobs[0].expires_at, result.picker.expectedExpiry, 'editing other fields must preserve the selected expiry instant');
  assert.equal(result.configured.jobs[0].automation.targetSessionId, 'fixture-session');
  assert.deepEqual(result.configured.jobs[0].automation.reasoning, {type:'level',id:'high'});
  assert.equal(result.configured.jobs[0].automation.notificationPolicy, 'failed');
  assert.deepEqual(result.emptyActive, {activeHidden: true, pausedVisible: true, suggestions: 6});
  assert.equal(result.menuPaused, true);
  assert.equal(result.activeCount, 0);
  assert.equal(result.pausedCount, 1);
  assert.equal(result.reopenedTitle, 'Edited weekly review');
  assert.match(result.rejected.error, /Fixture backend rejected save/);
  assert.equal(result.rejected.title, 'Unsaved title');
  assert.match(result.rejected.state.jobs[0].prompt, /Edited weekly review/);
  assert.doesNotMatch(result.rejected.state.jobs[0].prompt, /Unsaved title/);
  assert.equal(result.deleted.jobs.length, 0);
  assert.equal(result.refreshed.jobs.length, 1);
  assert.equal(result.refreshed.jobs[0].id, 'external');
  assert.deepEqual(result.refreshed.requests.map((request) => request.action), ['list', 'create', 'update', 'update', 'update', 'delete', 'list']);
});
