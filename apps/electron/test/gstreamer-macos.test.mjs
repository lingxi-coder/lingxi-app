import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDylibDependencies } from '../scripts/gstreamer-macos.mjs';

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
