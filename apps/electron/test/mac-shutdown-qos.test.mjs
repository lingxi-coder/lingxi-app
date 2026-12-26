import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('macOS quit scheduling only lends priority to runnable throttled workers and balances references', {
  skip: process.platform !== 'darwin',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'lingxi-quit-scheduling-'));
  try {
    const fixture = fileURLToPath(new URL('./fixtures/mac-shutdown-qos.c', import.meta.url));
    const binary = join(root, 'mac-shutdown-qos');
    execFileSync('xcrun', ['clang', '-Wall', '-Werror', fixture, '-o', binary]);
    assert.equal(execFileSync(binary, { encoding: 'utf8' }), 'ok\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
