// SIDE_TEST_BIN must point to a built bridge-server. Uses no real provider credentials.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electron from 'electron';
import assert from 'node:assert/strict';

assert.ok(process.env.SIDE_TEST_BIN);
const root = mkdtempSync('/tmp/side-restart-');
const session = randomUUID();
const probe = join(root, 'probe.cjs');
try {
  for (const directory of ['project', 'home', 'electron']) mkdirSync(join(root, directory), { mode: 0o700 });
  await build({
    entryPoints: [fileURLToPath(new URL('./side-restart-probe.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    outfile: probe,
  });
  for (const phase of ['1', '2']) {
    execFileSync(electron, ['--use-mock-keychain', probe], {
      stdio: 'inherit',
      timeout: 45_000,
      env: {
        PATH: process.env.PATH,
        HOME: join(root, 'home'),
        CFFIXED_USER_HOME: join(root, 'home'),
        TMPDIR: root,
        SIDE_TEST_BIN: process.env.SIDE_TEST_BIN,
        SIDE_TEST_ROOT: root,
        SIDE_TEST_SESSION: session,
        SIDE_TEST_PHASE: phase,
      },
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
