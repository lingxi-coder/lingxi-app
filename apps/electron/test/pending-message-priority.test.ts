import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SettingsStore } from '../src/main/settings.js';
import { parseSettings } from '../src/main/host-utils.js';
import { SETTINGS_VERSION, type PendingMessagePriority } from '../src/shared/settings.js';

test('pending priority is device-local, stable on restart and ignores invalid persisted values', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lingxi-pending-priority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SettingsStore(root);
  assert.equal(store.getPublic().pendingMessagePriority, undefined);
  const revision = store.getPublic().voiceRevision;
  for (const priority of ['now', 'next', 'later'] as const) {
    assert.equal(store.update({ pendingMessagePriority: priority }).pendingMessagePriority, priority);
    assert.equal(new SettingsStore(root).getPublic().pendingMessagePriority, priority);
    assert.equal(store.getPublic().voiceRevision, revision);
  }
  for (const invalid of [true, 1, 'NOW', 'interrupt', null, {}, undefined]) {
    assert.equal(parseSettings({ version: SETTINGS_VERSION, pendingMessagePriority: invalid }).pendingMessagePriority, undefined);
    assert.throws(() => store.update({ pendingMessagePriority: invalid as PendingMessagePriority }), /invalid pending/);
  }
  assert.equal(store.getPublic().pendingMessagePriority, 'later');
  assert.equal(store.getPublic().voiceFlowUseNow, undefined);
  for (const voiceFlowUseNow of [true, false]) {
    store.update({ voiceFlowUseNow });
    const saved = new SettingsStore(root).getPublic();
    assert.equal(saved.voiceFlowUseNow, voiceFlowUseNow);
    assert.equal(saved.pendingMessagePriority, 'later');
    assert.equal(saved.voiceRevision, revision);
  }
  assert.equal(parseSettings({ version: SETTINGS_VERSION, voiceFlowUseNow: 'true' }).voiceFlowUseNow, undefined);
  assert.throws(() => store.update({ voiceFlowUseNow: 1 as any }), /invalid voice flow/);
  assert.throws(() => store.update({ voiceFlowUseNow: true, pendingMessagePriority: 'now' }), /invalid pending/);
});
