import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { git, stopGitCommands } from '../src/main/git/command.js';

test('Git caps, timeout and explicit stop share one escalation and spare exited groups', { skip: process.platform === 'win32' }, async t => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321, stdin: Object.assign(new EventEmitter(), { end() {} }), stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const signals: unknown[] = [];
  let alive = true;
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(process, 'kill', (pid: number, signal: unknown) => {
    assert.equal(pid, -child.pid);
    if (signal === 0) {
      if (!alive) throw Object.assign(new Error(), { code: 'ESRCH' });
      return true;
    }
    signals.push(signal);
    return true;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['exited', 'hook', 'timeout', 'never exited', 'explicit stop', 'explicit cap', 'exact cap']) {
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.removeAllListeners();
    signals.length = 0;
    alive = true;
    const run = git('/fixture', ['status'], undefined, false, scenario === 'explicit cap' ? 1 : undefined);
    assert.ok(spawn.mock.callCount());
    if (scenario === 'timeout') t.mock.timers.tick(120_000);
    else {
      child.stdout.emit('data', Buffer.alloc(8 * 1024 * 1024));
      if (scenario !== 'exact cap') for (let i = 0; i < 6; ++i) child.stdout.emit('data', Buffer.alloc(128));
    }
    if (scenario.endsWith('cap')) {
      child.emit('close', 0);
      assert.equal((await run).truncated, scenario === 'explicit cap');
      t.mock.timers.tick(125_000);
      assert.deepEqual(signals, []);
      continue;
    }
    assert.deepEqual(signals, ['SIGTERM']);
    if (scenario === 'explicit stop') stopGitCommands(new Set(['/fixture']));
    if (scenario === 'never exited') t.mock.timers.tick(2000);
    alive = scenario === 'hook';
    child.emit('close', 0);
    await assert.rejects(run, scenario === 'timeout' ? /timed out/ : /size limit/);
    t.mock.timers.tick(125_000);
    assert.deepEqual(signals, ['exited', 'timeout'].includes(scenario) ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  }
});
