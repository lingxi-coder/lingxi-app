import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { parseDylibDependencies, preflightMacGStreamerRuntime, relocateCerberoBuildPaths } from '../scripts/gstreamer-macos.mjs';

test('universal Mach-O headers are excluded without losing slice-specific dependencies', () => {
  const path = '/SDK Files/libgstapp.dylib';
  const common = '\t@rpath/libglib.dylib (compatibility version 1.0.0, current version 1.0.0)';
  const output = [
    path + ' (architecture x86_64):', common, '\t/usr/lib/libSystem.B.dylib',
    path + ' (architecture arm64):', common, '\t/external SDK/libextra.dylib',
  ].join('\n');
  assert.deepEqual(parseDylibDependencies(output, path), [
    '@rpath/libglib.dylib', '/usr/lib/libSystem.B.dylib', '/external SDK/libextra.dylib',
  ]);
  assert.deepEqual(parseDylibDependencies(path + ':\n' + common, path), ['@rpath/libglib.dylib']);
});

test('only pinned universal SDK paths move and binary offsets stay fixed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cerbero-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'probe');
  const prefix = '/Users/nirbheek/projects/repos/cerbero.git/1.28/build/';
  const unrelated = '/Users/test/other-build/lib';
  const data = [prefix + 'dist/darwin_universal/arm64/lib', unrelated,
    prefix + 'sources/darwin_universal/x86_64/src', prefix + 'dist/other/lib'].join('\0');
  writeFileSync(file, data);
  relocateCerberoBuildPaths(file);
  const result = readFileSync(file, 'utf8');
  assert.equal(result.length, data.length);
  assert.equal(result.indexOf(unrelated), data.indexOf(unrelated));
  assert.equal(result.indexOf('x86_64/src'), data.indexOf('x86_64/src'));
  assert.equal(result.split('/var/empty/').length, 3);
  assert.ok(result.endsWith(prefix + 'dist/other/lib'));
});

test('GStreamer preflight requires an SDK only for dynamic linkage', t => {
  const sdk = process.env.LINGXI_GSTREAMER_SDK_MACOS;
  t.after(() => {
    if (sdk === undefined) delete process.env.LINGXI_GSTREAMER_SDK_MACOS;
    else process.env.LINGXI_GSTREAMER_SDK_MACOS = sdk;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  delete process.env.LINGXI_GSTREAMER_SDK_MACOS;
  let dependency = '/usr/lib/libSystem.B.dylib';
  t.mock.method(childProcess, 'execFileSync', (file, args) => {
    assert.equal(file, '/usr/bin/otool');
    assert.deepEqual(args, ['-L', '/sample']);
    return '/sample:\n\t' + dependency;
  });
  syncBuiltinESMExports();
  assert.equal(preflightMacGStreamerRuntime('/sample'), null);
  dependency = '@rpath/libgstreamer-1.0.dylib';
  assert.throws(() => preflightMacGStreamerRuntime('/sample'), /LINGXI_GSTREAMER_SDK_MACOS/);
  process.env.LINGXI_GSTREAMER_SDK_MACOS = '/';
  assert.deepEqual(preflightMacGStreamerRuntime('/sample'), { references: [dependency], sdkRoot: resolve('/') });
});
