import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBoundedFile } from '../src/main/boundedFile.js';

test('a growing file cannot increase the read buffer or silently return a partial document', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'bounded-reader-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'log');
  await fs.writeFile(path, 'hello');
  const open = fs.open;
  let requested = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (buffer: Buffer, start: number, length: number, position: number) => {
      requested += length;
      await fs.appendFile(path, 'too large');
      return read(buffer, start, length, position);
    });
    return handle;
  });
  await assert.rejects(readBoundedFile(path, 5), /changed while reading/);
  assert.equal(requested, 5);
});
