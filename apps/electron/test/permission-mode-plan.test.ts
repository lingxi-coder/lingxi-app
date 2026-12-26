import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientEvent } from '@lingxi/bridge-client';
import { emptyDesktopState, reduceDesktopEvent } from '../src/renderer/bridge/desktopState';
import { newSideChat, reduceSideChat } from '../src/renderer/bridge/sideChatState';
import { permissionModeOptions } from '../src/renderer/model/permissionModes';
import { assertCommandAllowedDuringTurn, validateClientCommand } from '../src/main/validation';

test('only three Chat policies are selectable and unknown startup state is conservative', () => {
  assert.deepEqual(permissionModeOptions('en').map(({ id, label }) => [id, label]), [
    ['default', 'Ask for approval'], ['auto', 'Approve for me'], ['bypassPermissions', 'Full access'],
  ]);
  assert.equal(emptyDesktopState().permissionMode, 'default');
  assert.throws(() => validateClientCommand({ type: 'set_plan_mode', enabled: 'false' }));
  assert.throws(() => validateClientCommand({ type: 'set_plan_mode', enabled: true, mode: 'bypassPermissions' }));
  assert.throws(() => assertCommandAllowedDuringTurn({ type: 'set_plan_mode', enabled: false }, true));
  for (const mode of ['default', 'auto', 'bypassPermissions'] as const) {
    assert.doesNotThrow(() => assertCommandAllowedDuringTurn({ type: 'set_permission_mode', mode }, true));
  }
});

test('independent main and side snapshots retain permission selections through Plan', () => {
  for (const mode of ['default', 'auto', 'bypassPermissions', 'dontAsk', 'acceptEdits']) {
    let main = emptyDesktopState();
    let side = newSideChat('child', 'parent');
    for (const active of [false, true, true, false]) {
      const event = { type: 'conversation_controls_changed', controls: {
        plan_active: active, permission: { effective: mode, requested: mode, options: [] },
      } } as ClientEvent;
      const before = side.desktop.planActive;
      main = reduceDesktopEvent(main, event);
      assert.equal(side.desktop.planActive, before);
      side = reduceSideChat(side, event);
      for (const state of [main, side.desktop]) {
        assert.equal(state.planActive, active);
        assert.equal(state.permissionMode, mode);
      }
    }
  }
});

function snapshot(mode: string, planning: boolean): ClientEvent {
  return {
    type: 'conversation_controls_changed',
    controls: {
      // The wire format omits plan_active when disabled.
      ...(planning ? { plan_active: true } : {}),
      permission: { effective: mode, requested: mode, options: [] },
    },
  } as ClientEvent;
}

test('leaving Plan keeps each chat’s latest explicit permission selection', () => {
  let main = reduceDesktopEvent(emptyDesktopState(), snapshot('bypassPermissions', true));
  let side = reduceSideChat(newSideChat('child', 'parent'), snapshot('default', true));
  main = reduceDesktopEvent(main, { type: 'permission_mode_changed', mode: 'auto' });
  side = reduceSideChat(side, { type: 'permission_mode_changed', mode: 'bypassPermissions' });
  assert.equal(main.planActive, true);
  assert.equal(side.desktop.planActive, true);
  side = reduceSideChat(side, snapshot('bypassPermissions', false));
  assert.equal(side.desktop.planActive, false);
  assert.equal(side.desktop.permissionMode, 'bypassPermissions');
  assert.equal(main.planActive, true);
  assert.equal(main.permissionMode, 'auto');
  main = reduceDesktopEvent(main, snapshot('auto', false));
  assert.equal(main.planActive, false);
  assert.equal(main.permissionMode, 'auto');
});
