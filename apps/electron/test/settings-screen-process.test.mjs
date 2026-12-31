import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSettingsScreenProcess, SETTINGS_QUIT } from './fixtures/settings-screen-process.mjs';

// Exercise real pipes and exit statuses without launching the desktop application.
function run(source, timeoutMs = 5000, shutdownMs) {
  return runSettingsScreenProcess(process.execPath, ['--input-type=module', '--eval', source], {
    scenario: 'shutdown-test', timeoutMs, shutdownMs,
  });
}

const success = `console.log(JSON.stringify({ pid: process.pid })); console.log('${SETTINGS_QUIT}0');`;

const driver = `
  import { EventEmitter } from 'node:events';
  import { runSettingsFixture } from '${new URL('./fixtures/settings-screen-process.mjs', import.meta.url).href}';
  const app = new EventEmitter();
  app.quit = () => app.emit('quit', {}, 0);
  app.exit = code => { process.exitCode = code; app.emit('quit', {}, code); };
`;

test('the driver finishes asynchronous cleanup before reporting success and quitting', async () => {
  const result = await run(`${driver}
    const result = { cleaned: false };
    await runSettingsFixture(app, async () => {
      try { return result; }
      finally {
        if (!app.emit('window-all-closed')) throw Error('premature quit');
        await new Promise(resolve => setImmediate(resolve));
        result.cleaned = true;
      }
    });
  `);
  assert.deepEqual(result, { cleaned: true });
});

test('the driver rejects a failed cleanup even after the scenario completes', async () => {
  await assert.rejects(run(`${driver}
    await runSettingsFixture(app, async () => {
      try { return { passed: true }; }
      finally { throw Error('cleanup failed'); }
    });
  `), /fixture exited 1 .*quit status: 1[\s\S]*cleanup failed/);
});

test('reads the complete UTF-8 result across pipe writes before a clean exit', async () => {
  const result = await run(`
    console.log('startup');
    const bytes = Buffer.from(JSON.stringify({ title: '设置', details: 'x'.repeat(100000) }));
    const split = bytes.indexOf('设') + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => {
      process.stdout.write(bytes.subarray(split));
      console.log('\\n${SETTINGS_QUIT}0');
    }, 10);
  `);
  assert.deepEqual(result, { title: '设置', details: 'x'.repeat(100000) });
});

test('macOS and Windows allow native exit to take longer than the inherited pipe grace period', {
  skip: !['darwin', 'win32'].includes(process.platform),
}, async () => {
  const { pid } = await run(`${success} setTimeout(() => {}, 1800);`);
  assert.ok(pid > 0);
});

test('a successful quit marker cannot turn a stalled process into a passing result', async () => {
  await assert.rejects(run(`${success} setTimeout(() => process.exit(8), 10000);`, 5000, 200), error => {
    assert.match(error.message, /did not exit after quit/);
    const { pid } = JSON.parse(error.message.split('\n')[1]);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    return true;
  });
});

test('a helper holding inherited output pipes cannot stall a completed scenario', {
  skip: process.platform === 'win32',
  timeout: 5000,
}, async () => {
  const { pid } = await run(`
    import { spawn } from 'node:child_process';
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
    helper.unref();
    console.log(JSON.stringify({ pid: helper.pid }));
    console.log('${SETTINGS_QUIT}0');
  `);
  assert.ok(pid > 0);
});

test('a result alone does not turn a hang or an early exit into success', async () => {
  await assert.rejects(run('console.log("{}"); setTimeout(() => {}, 10000);', 500), /timed out/);
  await assert.rejects(run('console.log("{}");'), /quit status: missing/);
});

test('requires valid output, a successful quit event and no unexpected exit', async () => {
  await assert.rejects(run(`console.log('${SETTINGS_QUIT}0')`), /fixture exited/);
  await assert.rejects(run(`console.log('{'); console.log('${SETTINGS_QUIT}0')`), /Invalid .*output/);
  await assert.rejects(run(`console.log('{}'); console.log('${SETTINGS_QUIT}1')`), /quit status: 1/);
  await assert.rejects(run(`${success} process.exitCode = 7;`), /fixture exited 7/);
});

test('an unexpected signal after the quit marker still fails the scenario', {
  skip: process.platform === 'win32',
}, async () => {
  await assert.rejects(run(`${success} process.kill(process.pid, 'SIGTERM');`), /fixture exited SIGTERM/);
});
