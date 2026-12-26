import { electronTestSwitches } from './electron-test-environment.mjs';
import { spawn } from 'node:child_process';
import electronBinary from 'electron';

// Both drivers write one complete line after their assertions. Bare Electron
// can hang on macOS after the hidden window is destroyed.
export async function runFusionFixture(driver, url, cwd, userData) {
  const child = spawn(electronBinary, [...electronTestSwitches, driver, url], {
    cwd, env: { ...process.env, LINGXI_TEST_USER_DATA: userData }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  let timer;
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    child.stderr.on('data', chunk => { errors += chunk; });
    child.stdout.setEncoding('utf8');
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timed out: ${driver}\n${errors}`)), 35_000);
      child.once('error', reject);
      child.stdout.on('data', chunk => {
        output += chunk;
        // The Windows Electron launcher can print a blank line before startup.
        if (output.endsWith('\n') && output.trim()) resolve(output.trim());
      });
      child.once('close', code => reject(new Error(`Fixture exited without a result (${code})\n${errors}`)));
    });
  } finally {
    clearTimeout(timer);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const force = setTimeout(() => child.kill('SIGKILL'), 1500);
      await exited;
      clearTimeout(force);
    }
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
