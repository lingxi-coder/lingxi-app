import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClientCommand, PermissionModeId } from '@lingxi/bridge-client';
import { SessionRuntime } from '../src/main/bridge.js';
import { ownerPreferenceHooks } from '../src/main/bots/ownerPreferences.js';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';
import { SettingsStore } from '../src/main/settings.js';

const OWNER_REF = { projectPath: '/projects/owners', sessionId: '11111111-2222-4333-8444-555555555555' };
const BOT_REF = { projectPath: '/bots/abc/workspace', sessionId: '99999999-2222-4333-8444-555555555555' };
const isBot = (ref: { projectPath: string }) => ref.projectPath.startsWith('/bots/');

/** The runtime the manager would build for a session, with a client that answers nothing until told to. */
function sessionOf(manager: SessionRuntimeManager, ref: typeof OWNER_REF) {
  const commands: ClientCommand[] = [];
  const client = Object.assign(new EventEmitter(), { sendCommand: (command: ClientCommand) => { commands.push(command); } });
  const instance = new SessionRuntime((manager as any).runtimeOptions(ref));
  Object.assign(instance, { client, activeWorkspace: ref.projectPath, activeWorkspaceTrusted: true });
  (instance as any).wireClient(client, 0);
  return { instance, client, commands };
}

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'lingxi-bot-preferences-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = new SettingsStore(dir);
  settings.setLastPermissionMode('acceptEdits');
  settings.setLastFastMode(true);
  const manager = new SessionRuntimeManager({
    launchConfig: (ref) => ({ workspace: ref.projectPath, sessionId: ref.sessionId, trusted: true }),
    ...ownerPreferenceHooks(settings, isBot),
  });
  return { dir, settings, manager };
}

const acknowledge = (client: EventEmitter, mode: PermissionModeId) => client.emit('event', { type: 'permission_mode_changed', mode });
const typesOf = (commands: ClientCommand[]) => commands.filter((command) => command.type !== 'get_audio_session_context');

test('the hooks give the owner\'s sessions the owner\'s choices and a Bot\'s sessions none', () => {
  const calls: unknown[][] = [];
  const hooks = ownerPreferenceHooks({
    getLastPermissionMode: () => 'acceptEdits', setLastPermissionMode: (mode) => { calls.push(['mode', mode]); },
    getLastFastMode: () => true, setLastFastMode: (enabled) => { calls.push(['fast', enabled]); },
  }, isBot);
  assert.equal(hooks.getSavedPermissionMode(OWNER_REF), 'acceptEdits');
  assert.equal(hooks.getSavedFastMode(OWNER_REF), true);
  assert.equal(hooks.getSavedPermissionMode(BOT_REF), undefined);
  assert.equal(hooks.getSavedFastMode(BOT_REF), undefined);
  hooks.onPermissionModeSelected(OWNER_REF, 'auto');
  hooks.onFastModeSelected(OWNER_REF, false);
  hooks.onPermissionModeSelected(BOT_REF, 'dontAsk');
  hooks.onFastModeSelected(BOT_REF, false);
  assert.deepEqual(calls, [['mode', 'auto'], ['fast', false]], 'only the owner\'s sessions write');
});

test('the same manager restores permission and Fast preferences only for the owner', async (t) => {
  const f = fixture(t);
  const owner = sessionOf(f.manager, OWNER_REF);
  const mode = (owner.instance as any).restorePermissionMode();
  const fast = (owner.instance as any).restoreFastMode();
  assert.deepEqual(typesOf(owner.commands), [{ type: 'set_permission_mode', mode: 'acceptEdits' }, { type: 'set_fast_mode', enabled: true }]);
  acknowledge(owner.client, 'acceptEdits');
  owner.client.emit('event', { type: 'fast_mode_changed', enabled: true });
  await Promise.all([mode, fast]);

  const bot = sessionOf(f.manager, BOT_REF);
  await (bot.instance as any).restorePermissionMode();
  await (bot.instance as any).restoreFastMode();
  assert.deepEqual(bot.commands, [], 'no mode or Fast mode is imposed on the Bot');
});

test('Bot changes stay local and owner Plan changes preserve the saved permission mode', async (t) => {
  const f = fixture(t);
  const bot = sessionOf(f.manager, BOT_REF);
  const botPending = bot.instance.dispatchCommand({ type: 'set_permission_mode', mode: 'dontAsk' });
  assert.deepEqual(bot.commands, [{ type: 'set_permission_mode', mode: 'dontAsk' }], 'the engine is told');
  acknowledge(bot.client, 'dontAsk');
  await botPending;
  const botFast = bot.instance.dispatchCommand({ type: 'set_fast_mode', enabled: false });
  bot.client.emit('event', { type: 'fast_mode_changed', enabled: false });
  await botFast;
  assert.equal(f.settings.getLastPermissionMode(), 'acceptEdits', 'the owner\'s mode is as they left it');
  assert.equal(f.settings.getLastFastMode(), true);
  assert.equal(new SettingsStore(f.dir).getLastPermissionMode(), 'acceptEdits', 'on disk too');

  const owner = sessionOf(f.manager, OWNER_REF);
  const ownerPending = owner.instance.dispatchCommand({ type: 'set_permission_mode', mode: 'dontAsk' });
  acknowledge(owner.client, 'dontAsk');
  await ownerPending;
  assert.equal(f.settings.getLastPermissionMode(), 'dontAsk');
  const plan = owner.instance.dispatchCommand({ type: 'set_plan_mode', enabled: true });
  assert.deepEqual(owner.commands.at(-1), { type: 'set_plan_mode', enabled: true });
  owner.client.emit('event', { type: 'conversation_controls_changed', controls: {
    plan_active: true, permission: { effective: 'dontAsk', requested: 'dontAsk', options: [] },
  } });
  await plan;
  const ownerFast = owner.instance.dispatchCommand({ type: 'set_fast_mode', enabled: false });
  owner.client.emit('event', { type: 'fast_mode_changed', enabled: false });
  await ownerFast;
  assert.equal(f.settings.getLastPermissionMode(), 'dontAsk', 'Plan preserves the saved permission mode');
  assert.equal(f.settings.getLastFastMode(), false);
});
