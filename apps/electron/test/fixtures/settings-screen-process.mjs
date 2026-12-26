import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

export const SETTINGS_QUIT = 'LINGXI_SETTINGS_QUIT:';

// The driver owns shutdown. Let it finish cleanup after the last window closes,
// flush the result, then mark the actual quit event before Electron stops JS.
export async function runSettingsFixture(app, main) {
  app.on('window-all-closed', () => {});
  app.once('quit', (_event, code) => writeSync(1, `${SETTINGS_QUIT}${code}\n`));
  try {
    const result = await main();
    process.stdout.write(`${JSON.stringify(result)}\n`, () => app.quit());
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`, () => app.exit(1));
  }
}

// On macOS the native process can stay alive long after Electron emits quit.
// A helper can also outlive the main process and hold the stdout pipe open.
export async function runSettingsScreenProcess(executable, args, {
  cwd, env, scenario, timeoutMs = 60_000, shutdownMs = 1500,
}) {
  const group = process.platform !== 'win32';
  const child = spawn(executable, args, { cwd, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  let quitCode;
  let timedOut = false;
  let forced = false;
  let shuttingDown = false;
  const stop = () => {
    const running = child.exitCode === null && child.signalCode === null;
    if (group && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        forced = running;
      } catch {
        if (running) forced = child.kill('SIGKILL');
      }
    } else if (running) {
      forced = child.kill('SIGKILL');
    }
    child.stdout.destroy();
    child.stderr.destroy();
  };
  let timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  const beginShutdown = () => {
    if (shuttingDown || timedOut) return;
    shuttingDown = true;
    clearTimeout(timer);
    timer = setTimeout(stop, shutdownMs);
  };
  child.once('exit', beginShutdown);
  const lines = createInterface({ input: child.stdout });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  lines.on('line', line => {
    if (quitCode !== undefined) return;
    if (line.startsWith(SETTINGS_QUIT)) {
      quitCode = line.slice(SETTINGS_QUIT.length);
      beginShutdown();
    } else if (line.trim()) {
      output = line;
    }
  });

  try {
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const label = `Electron SettingsScreen "${scenario}" fixture`;
    if (timedOut) throw new Error(`${label} timed out\n${output}\n${errors}`);
    if (quitCode !== '0' || !output || (code !== 0 && !(forced && signal === 'SIGKILL'))) {
      throw new Error(`${label} exited ${code ?? signal} (quit status: ${quitCode ?? 'missing'})\n${errors}`);
    }
    if (forced) console.warn(`${label} required process cleanup after Electron confirmed quit`);
    try { return JSON.parse(output); }
    catch (error) { throw new Error(`Invalid ${label} output: ${output}`, { cause: error }); }
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}
