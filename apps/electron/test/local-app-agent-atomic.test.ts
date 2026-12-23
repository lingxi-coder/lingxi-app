import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from '../src/main/local-apps/store.ts';

test('atomic JSON does not rename an aborted temporary write over the original', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-atomic-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'record.json');
  await fs.writeFile(target, '{"original":true}');
  const writable = fs as any;
  const writeFile = writable.writeFile, rename = writable.rename;
  let release!: () => void, entered!: () => void, renameCalls = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  writable.writeFile = async (...args: any[]) => {
    const result = await writeFile(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(`${target}.`) && args[0].endsWith('.tmp')) { entered(); await blocked; }
    return result;
  };
  writable.rename = async (...args: any[]) => { renameCalls++; return rename(...args); };
  const controller = new AbortController();
  try {
    const pending = assert.rejects(atomicJson(target, { original: false }, controller.signal), /revoked/);
    await waiting;
    controller.abort(new Error('revoked'));
    release(); await pending;
    assert.equal(renameCalls, 0);
    assert.equal(await fs.readFile(target, 'utf8'), '{"original":true}');
    assert.deepEqual(await fs.readdir(root), ['record.json']);
  } finally {
    release(); writable.writeFile = writeFile; writable.rename = rename;
  }
});

test('Windows sharing violations retry only the atomic rename and honor revocation', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'local-app-busy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'preferences.json');
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const rename = fs.rename;
  const controller = new AbortController();
  let calls = 0;
  try {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
    fs.rename = async (from, to) => {
      if (++calls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return rename(from, to);
    };
    await atomicJson(target, { grants: [] });
    assert.equal(calls, 3);
    fs.rename = async () => {
      calls++;
      controller.abort(new Error('revoked'));
      throw Object.assign(new Error('busy'), { code: 'EPERM' });
    };
    await assert.rejects(atomicJson(target, { grants: ['files'] }, controller.signal), /revoked/);
    assert.equal(calls, 4);
    fs.rename = async () => {
      calls++;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    };
    await assert.rejects(atomicJson(target, {}), /denied/);
    assert.equal(calls, 5);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { grants: [] });
    assert.deepEqual(await fs.readdir(root), ['preferences.json']);
  } finally {
    fs.rename = rename;
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});
