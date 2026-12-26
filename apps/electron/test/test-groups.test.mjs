import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { testGroups, workerCount } from '../scripts/run-tests.mjs';

test('Electron groups cover each discovered file once and default to serial', () => {
  const files = [...readdirSync(new URL('.', import.meta.url)), 'new-suite.test.ts', 'new-suite.test.mjs'];
  const { parallel, serial } = testGroups(files);
  const expected = files.filter(file => !file.startsWith('.') && (file.endsWith('.test.ts') || file.endsWith('.test.mjs')));
  assert.deepEqual([...parallel, ...serial].sort(), expected.map(name => 'test/' + name).sort());
  for (const name of ['new-suite.test.ts', 'new-suite.test.mjs', 'packaging.test.mjs']) assert.ok(serial.includes('test/' + name));
  for (const name of ['file-mentions', 'git-activity']) assert.ok(parallel.includes('test/' + name + '.test.ts'));
});

test('file parallelism respects available cores, memory and the hard ceiling', () => {
  assert.equal(workerCount(8, 256), 1);
  assert.equal(workerCount(8, 3 * 2 ** 30), 2);
  assert.equal(workerCount(1, 12 * 2 ** 30), 1);
  assert.equal(workerCount(8, 12 * 2 ** 30), 4);
});
