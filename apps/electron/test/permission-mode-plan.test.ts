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
});

test('independent main and side snapshots retain legacy and current selections through Plan', () => {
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
    main = reduceDesktopEvent(main, { type: 'permission_mode_changed', mode: 'plan' });
    assert.equal(main.planActive, true);
    assert.equal(main.permissionMode, mode);
    main = reduceDesktopEvent(main, { type: 'permission_mode_changed', mode: 'auto' });
    assert.equal(main.planActive, true);
    assert.equal(main.permissionMode, 'auto');
  }
});
