import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const windows = process.platform === 'win32';
const bash = windows ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '/bin/bash';
const extension = windows ? '.exe' : '';
const helper = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../scripts/native-path-remapping.sh'), 'utf8')
  .replaceAll('\r\n', '\n');

test('native remapping rejects whitespace paths before exporting malformed compiler flags', () => {
  for (const index of [0, 1, 2, 3]) {
    const paths = ['/source', '/cargo-home', '/rustup', '/target'];
    paths[index] += ' with spaces';
    const result = spawnSync(bash, ['-c', `
      ${helper}
      configure_native_path_remapping "$1" "$2" "$3" "$4"
    `, 'native-path-test', ...paths], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /directories without whitespace/);
  }
});

test('native dependency diagnostics omit build paths and retain caller compiler flags', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lingxi-native-paths-'));
  try {
    const cargoHome = join(directory, 'cargo-home');
    const target = join(directory, 'target');
    mkdirSync(cargoHome);
    mkdirSync(target);
    const source = join(cargoHome, 'dependency.c');
    writeFileSync(source, '#include <stdio.h>\nint main(void) { printf("%d %s\\n", CALLER_FLAG, __FILE__); return 0; }\n');
    // Match native compiler paths exactly. Git Bash must not reinterpret
    // /cargo-home in the prefix map as a path under its installation.
    const inputs = [directory, cargoHome, join(directory, 'rustup'), target, source]
      .map(path => windows ? path.replaceAll('\\', '/') : path);
    execFileSync(bash, ['-c', `
      set -e
      ${helper}
      export CFLAGS=-DCALLER_FLAG=7 CXXFLAGS=-DCALLER_FLAG=9
      configure_native_path_remapping "$1" "$2" "$3" "$4"
      ${windows ? 'clang' : 'cc'} $CFLAGS "$5" -o "$4/c-probe${extension}"
      ${windows ? 'clang++' : 'c++'} $CXXFLAGS -x c++ "$5" -o "$4/cxx-probe${extension}"
    `, 'native-path-test', ...inputs], {
      env: windows ? { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } : process.env,
    });
    for (const [name, flag] of [['c-probe', 7], ['cxx-probe', 9]]) {
      const binary = join(target, name + extension);
      // Clang emits __FILE__ using the target platform's path separators.
      assert.equal(execFileSync(binary, { encoding: 'utf8' }).trim(), `${flag} ${join('/cargo-home', 'dependency.c')}`);
      const bytes = readFileSync(binary);
      for (const path of new Set([directory, inputs[0]])) assert.equal(bytes.includes(Buffer.from(path)), false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
