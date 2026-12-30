/**
 * When the model picker may be refused, and when it may not.
 *
 * The rule: only while nothing is up to take the change. A composer that cannot
 * SEND — no provider connected, no trusted workspace, a catalog that never
 * arrived — must still let the user change model, because that control is the
 * way out of those states. A disconnected engine may refuse it, because the
 * switch would be lost; and it must come back by itself when the engine does.
 *
 * `desktop.models` comes from one `list_models` reply per connection. Activating
 * Codex authentication restarts the engine mid-connection, and the restarted
 * engine reports `connected` while the activation is still running — the window
 * in which the renderer's whole listing batch used to be refused. The catalog
 * stayed empty, and the composer's pill, `disabled` on an empty catalog, could
 * not be opened again for the life of the app. Both halves are asserted here in
 * a real window: the pill opens, and opening it asks for the catalog again.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRendererFixture } from './support/run-renderer-fixture.mjs';

test('the model control is refused only when nothing is up to take the change', async () => {
  const result = await runRendererFixture('composer-draft', {
    driver: 'model-picker-recovery-electron.mjs',
    timeoutMs: 45_000,
    dedupe: ['react', 'react-dom', 'firebase', 'qrcode-generator', 'livekit-client'],
  });
  const { empty, opened, listed, notReady, openedWhileNotReady, disconnected, reconnected } = result;

  // Empty is "not heard yet", not "nothing to pick": the engine always lists
  // at least the current model, whose name the pill is already showing.
  assert.equal(empty.disabled, false, 'the model pill was disabled with an empty catalog');
  assert.ok(empty.reachable, 'the model pill was not reachable at its own centre');
  assert.match(empty.aria, /^Model: Auto, reasoning /, 'the pill stopped naming the current model');
  // The click below is the only thing that may ask; a picker that refreshed on
  // its own would make the assertion after it meaningless.
  assert.equal(empty.refreshes, 0);

  assert.ok(opened, 'the driver stopped before opening the picker');
  assert.equal(opened.refreshes, 1, 'opening the picker did not re-request the model catalog');

  // And the reply it asked for lands in the list.
  assert.equal(listed.rows, 4);
  assert.equal(listed.firstRowLabel, 'OpenRouter Auto');

  // A composer that cannot SEND — no provider connected, no trusted workspace
  // — must still let the model change; that control is the way out. The
  // Add context button proves `ready` really did go false.
  assert.equal(notReady.addContext, true, 'the fixture never actually left the ready state');
  assert.equal(notReady.trigger, false, 'the model pill was disabled by a composer that merely cannot send');
  assert.ok(openedWhileNotReady, 'the picker would not open while the composer could not send');

  // The one refusal that is not a lie: nothing is up to take the change.
  assert.equal(disconnected.trigger, true, 'the model pill stayed live with no engine to take the switch');
  assert.equal(disconnected.menu, false, 'an open picker survived the engine it was commanding going away');
  // And it recovers by itself — no app restart, which is what the original
  // defect required.
  assert.equal(reconnected, false, 'the model pill did not come back when the engine did');
});
