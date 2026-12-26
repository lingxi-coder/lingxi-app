import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveServerBin } from '../src/main/bridgeDiscovery.js';
import { Worker } from 'node:worker_threads';
import { AsyncStorageChecks, windowsBotAvailable, windowsPrivateStorage, windowsPrivateStorageAsync } from '../src/main/bots/windowsIsolation.js';

if (process.platform === 'win32') {
  test('native Bot shell has no inherited credentials, host file access or child processes', async t => {
    const root = mkdtempSync(join(tmpdir(), 'lingxi-bot-scope-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'private');
    windowsPrivateStorage(dir, 'create');
    const file = join(dir, 'private.txt');
    writeFileSync(file, 'host');
    const info = statSync(file, { bigint: true });
    assert.equal(windowsPrivateStorage(file, 'file'), String(info.dev) + ':' + String(info.ino));
    assert.equal(await windowsPrivateStorageAsync(file, 'file'), String(info.dev) + ':' + String(info.ino));
    const alias = join(dir, 'alias');
    linkSync(file, alias);
    assert.throws(() => windowsPrivateStorage(file, 'file'), /UNSAFE_TEAM_STORAGE/);
    await assert.rejects(windowsPrivateStorageAsync(file, 'file'), /UNSAFE_TEAM_STORAGE/);
    unlinkSync(alias);
    assert.equal(windowsPrivateStorage(file, 'file'), String(info.dev) + ':' + String(info.ino));
    // Test the native probe protocol separately from the cached availability
    // check. Never include paths, environments or raw subprocess output in CI.
    const probe = spawnSync(resolveServerBin(), ['--windows-bot-probe'], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 4096,
    });
    const category = /Windows Bot isolation unavailable: ((?:setup|shell) [0-9A-F]{8})/u
      .exec(probe.stderr ?? '')?.[1] ?? (probe.error ? 'spawn' : 'protocol');
    assert.equal(probe.status, 0, `isolated PowerShell probe failed (${category})`);
    assert.equal(probe.stdout.trim() === 'OK', true, 'unexpected probe response');
    assert.equal(windowsBotAvailable(), true);
    const input = [
      "if ($env:BOT_ISOLATION_SENTINEL) { exit 11 }",
      "if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { exit 14 }",
      "if (Test-Path -LiteralPath '" + file.replaceAll("'", "''") + "' -ErrorAction SilentlyContinue) { exit 12 }",
      "try { Start-Process -FilePath 'cmd.exe' -ArgumentList '/c exit' -Wait -ErrorAction Stop; exit 13 } catch {}",
      'exit 23',
    ].join('; ');
    const child = spawnSync(resolveServerBin(), ['--windows-bot-shell', input], {
      env: { ...process.env, BOT_ISOLATION_SENTINEL: 'test-only' }, timeout: 30_000, windowsHide: true,
    });
    assert.equal(child.status, 23, 'only an isolated PowerShell process may return the test marker');
  });
}

test('async checks keep timers live, serialize native replies and reject denials', async t => {
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    let busy = false;
    parentPort.on('message', ({id, path}) => {
      if (busy) process.exit(1);
      busy = true;
      setTimeout(() => {
        busy = false;
        parentPort.postMessage({ id, value: path === 'deny' ? '' : '1:' + path });
      }, 12);
    });
  `, { eval: true, execArgv: [] });
  t.after(async () => { await worker.terminate(); });
  const checks = new AsyncStorageChecks(() => worker);
  let ticks = 0;
  const timer = setInterval(() => ++ticks, 2);
  t.after(() => clearInterval(timer));
  const paths = Array.from({ length: 12 }, (_, index) => String(index));
  const result = await Promise.all(paths.map(path => checks.check(path, 'directory')));
  assert.deepEqual(result, paths.map(path => '1:' + path));
  assert.ok(ticks > 0);
  t.diagnostic(`interval ticks during 12 delayed checks: ${ticks}`);
  await assert.rejects(checks.check('deny', 'file'), /UNSAFE_TEAM_STORAGE/);
  assert.equal(await checks.check('23', 'file'), '1:23');
});

test('timeout, worker exit and stale replies retire only the failed storage worker', async t => {
  const workers = ['timeout', 'exit', 'wrong', 'success'].map(mode => new Worker(`
    const { parentPort } = require('node:worker_threads');
    const mode = '${mode}';
    parentPort.on('message', ({ id }) => {
      if (mode === 'timeout') return;
      if (mode === 'exit') process.exit(1);
      parentPort.postMessage({ id: mode === 'wrong' ? id - 1 : id, value: '1:9' });
    });
  `, { eval: true, execArgv: [] }));
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
  await Promise.all(workers.map(worker => new Promise(resolve => worker.once('online', resolve))));
  let next = 0;
  const checks = new AsyncStorageChecks(() => workers[next++], 500);
  for (let i = 0; i < 3; i++) await assert.rejects(checks.check('bad', 'file'), /UNSAFE_TEAM_STORAGE/);
  assert.equal(await checks.check('good', 'file'), '1:9');
  assert.equal(next, 4);
});
