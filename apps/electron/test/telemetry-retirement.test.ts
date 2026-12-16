import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SessionRuntimeManager } from '../src/main/sessionRuntimeManager.js';
import { DesktopTelemetry } from '../src/main/telemetry.js';
import { resolveDesktopTelemetry } from '../src/main/telemetryPolicy.js';

function fixture() {
  const ref = { projectPath: '/fixture', sessionId: randomUUID() };
  const manager = new SessionRuntimeManager({ launchConfig: () => ({workspace:ref.projectPath, trusted:true}) });
  const outcomes: unknown[] = [];
  const telemetry = new DesktopTelemetry(resolveDesktopTelemetry({LINGXI_ENABLE_TELEMETRY:'1'}), '1.0.0', {
    export: (spans, done) => { outcomes.push(...spans.map(s => s.attributes.outcome)); done({code:0}); },
    shutdown: async () => {},
  });
  return { manager, ref, telemetry, outcomes };
}
for (const scope of ['session','project','eviction']) {
  test('revocation sees the retiring instance during ' + scope, async () => {
    const { manager, ref, telemetry, outcomes } = fixture();
    const runtime = await manager.ensure(ref,false) as any;
    runtime.telemetry = telemetry;
    telemetry.beginTurn(1);
    telemetry.endTurn('completed');
    let release!: () => void;
    runtime.restartChain = new Promise<void>(resolve => { release = resolve; });
    let closing;
    if (scope === 'eviction') {
      (manager as any).maxCachedRuntimes = 0;
      (manager as any).trimCache();
      closing = runtime.disposePromise;
    } else closing = scope === 'session' ? manager.closeSession(ref) : manager.closeProject(ref.projectPath);
    try {
      assert.equal(manager.get(ref.sessionId), undefined);
      const disabled = manager.disableTelemetry();
      assert.equal(runtime.telemetryRevoked, true);
      release();
      await Promise.all([closing,disabled]);
      assert.deepEqual(outcomes, []);
    } finally { release(); await manager.dispose(); }
  });
}
test('untracked send failure does not finish the foreground span', async () => {
  const { manager, ref, telemetry, outcomes } = fixture();
  const runtime = await manager.ensure(ref,false) as any;
  runtime.telemetry = telemetry;
  for (let i = 1; i <= 64; i++) telemetry.beginTurn(i);
  runtime.requireClient = () => ({sendPrompt: () => { throw Error('send failed'); }});
  assert.throws(() => runtime.sendPreparedPrompt('x',[],65), /send failed/);
  await telemetry.forceFlush();
  assert.deepEqual(outcomes, []);
  telemetry.endTurn('completed');
  await telemetry.forceFlush();
  assert.deepEqual(outcomes, ['completed']);
  await manager.dispose();
});
