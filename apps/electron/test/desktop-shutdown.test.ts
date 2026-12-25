import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { sanitizeDiagnostic } from '../src/main/host-utils.js';

// Execute the entry point's actual shutdown aggregation without importing
// Electron or starting the app. No parallel shutdown implementation is tested.
const source = ts.createSourceFile('index.ts', readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
let shutdown: ts.CallExpression | undefined;
function findShutdown(node: ts.Node): void {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'finally'
    && node.arguments.some(argument => ts.isArrowFunction(argument) && argument.body.getText(source).includes('app.quit()'))) shutdown = node;
  ts.forEachChild(node, findShutdown);
}
findShutdown(source);
assert.ok(shutdown, 'the real Desktop shutdown completion must be exercised');
const script = ts.transpileModule(`(${shutdown.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('a cancelled quit keeps IPC alive and repeated quit requests wait for the same drain', async () => {
  let registration: ts.Node | undefined = shutdown;
  while (registration && !(ts.isCallExpression(registration) && registration.expression.getText(source) === 'app.on')) {
    registration = registration.parent;
  }
  assert.ok(registration);
  const app = new EventEmitter();
  const emitQuit = (name: string) => {
    let prevented = false;
    app.emit(name, { preventDefault() { prevented = true; } });
    return prevented;
  };
  let disposals = 0, quits = 0;
  let finishUsage!: () => void;
  const usageDrain = new Promise<void>(resolve => { finishUsage = resolve; });
  let release!: () => void;
  const drain = new Promise<void>(resolve => { release = resolve; });
  runInNewContext(ts.transpileModule(registration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    app: Object.assign(app, { quit() { if (!emitQuit('will-quit')) quits++; } }),
    dailyUsageStore: { flush: () => usageDrain },
    shutdownState: 'running', host: { dispose() { disposals++; return drain; } },
    marketplaceSeed: new AbortController(), clearInterval, sanitizeDiagnostic,
    stopTeams: undefined, teamConnector: undefined, desktopUpdates: undefined,
    disposeProviderAccounts: undefined, notifier: undefined, localApps: undefined,
    git: undefined, terminals: undefined, nativeAudio: undefined, voiceOverlay: undefined, bridge: undefined, browserIntegration: undefined,
    remoteControl: undefined, remotePolicyTimer: undefined, remoteGateway: undefined, botRouter: undefined,
    marketplaceSeedStopped: undefined, flushConversationSpaces: undefined, shutdownDiagnostics: undefined,
  });
  emitQuit('before-quit'); // A window can veto quit here. Electron then skips will-quit.
  assert.equal(disposals, 0);
  assert.equal(emitQuit('will-quit'), true);
  assert.equal(emitQuit('will-quit'), true);
  assert.equal(disposals, 1);
  assert.equal(quits, 0);
  release();
  await setImmediate();
  assert.equal(quits, 0, 'pending usage writes must finish before exit');
  finishUsage();
  await setImmediate();
  assert.equal(quits, 1);
});

test('a failed shutdown phase cannot quit before delayed provider cleanup settles', async t => {
  let release!: () => void;
  const providerDrain = new Promise<void>(resolve => { release = resolve; });
  let releaseDiagnostics!: () => void;
  const diagnosticsDrain = new Promise<void>(resolve => { releaseDiagnostics = resolve; });
  let flushes = 0;
  let quits = 0;
  const events: Array<{ phase: string; status: string }> = [];
  const completion: Promise<void> = runInNewContext(script, {
    shutdownPhases: [
      ['provider_accounts', () => providerDrain],
      ['audio', async () => { throw new Error('audio cleanup failed'); }],
      ['bridge', async () => {}],
    ],
    flushConversationSpaces: async () => {},
    shutdownDiagnostics: {
      add: (_level: string, _source: string, value: string) => events.push(JSON.parse(value)),
      flush: () => { flushes++; return diagnosticsDrain; },
    },
    app: { quit: () => { quits++; } },
    sanitizeDiagnostic,
  });
  // Observe a regression's rejection too, so the ordering assertion identifies
  // premature quit rather than leaving an unhandled rejected promise.
  const settled = completion.catch(() => {});
  t.after(async () => { release(); releaseDiagnostics(); await settled; });
  await setImmediate();
  assert.ok(events.some(event => event.phase === 'audio' && event.status === 'failed'));
  assert.ok(events.some(event => event.phase === 'bridge' && event.status === 'completed'));
  assert.equal(quits, 0, 'failed audio cleanup must still wait for the provider lock drain');
  assert.equal(flushes, 0, 'diagnostics flush starts after all shutdown producers settle');
  release();
  await setImmediate();
  assert.equal(flushes, 1);
  assert.equal(quits, 0, 'quit waits for the queued shutdown diagnostics');
  releaseDiagnostics();
  await completion;
  assert.ok(events.some(event => event.phase === 'provider_accounts' && event.status === 'completed'));
  assert.equal(quits, 1);
});

test('a conversation flush failure is recorded and still completes diagnostics and quit', async () => {
  const events: string[] = [];
  await runInNewContext(script, {
    shutdownPhases: [],
    flushConversationSpaces: async () => { throw new Error('conversation flush failed'); },
    shutdownDiagnostics: {
      add: (level: string, _source: string, value: string) => events.push(`${level}:${value}`),
      flush: async () => { events.push('diagnostics flushed'); },
    },
    sanitizeDiagnostic,
    app: { quit: () => { events.push('quit'); } },
  });
  assert.ok(events.some(event => event.includes('"phase":"conversation_spaces","status":"failed"')));
  assert.ok(events.some(event => event.includes('conversation flush failed')));
  assert.deepEqual(events.slice(-2), ['diagnostics flushed', 'quit']);
});
