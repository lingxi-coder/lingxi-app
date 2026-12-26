import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { GitService } from '../src/main/git';
import type { GitFile, GitRequest, GitResult, GitStatus } from '../src/shared/git';

interface Repository { root: string; gitDir: string; commonDir: string }
interface ServiceInternals {
  status(repo: Repository): Promise<GitStatus>;
  git(cwd: string, args: string[]): Promise<unknown>;
  checkedPath(repo: Repository, value: string): Promise<string>;
  perform(repo: Repository, request: GitRequest): Promise<GitResult>;
}

function file(path: string, oldPath?: string, conflict = false): GitFile {
  return { path, oldPath, index: 'M', working: ' ', untracked: false, conflict, additions: 0, deletions: 0, binary: false };
}

function fixture(t: TestContext, root = '/repository') {
  const service = new GitService();
  t.after(() => service.dispose());
  const internal = service as unknown as ServiceInternals;
  const repo = { root, gitDir: join(root, '.git'), commonDir: join(root, '.git') };
  const status: GitStatus = {
    available: true, repository: true, ...repo, branch: 'main', head: 'head', ahead: 0, behind: 0,
    files: [], token: 'current-token', busy: false, mergeOwned: false, merging: false, remotes: [],
  };
  const commands: string[][] = [];
  t.mock.method(internal, 'status', async () => status);
  t.mock.method(internal, 'git', async (_cwd: string, args: string[]) => { commands.push(args); });
  return { internal, repo, status, commands };
}

test('bulk stage and unstage keep first status match, rename expansion order, and deduplication', async (t) => {
  const f = fixture(t);
  f.status.files = [file('new', 'old'), file('new', 'wrong-old'), file('plain'), file('conflict', undefined, true)];
  const checked: string[] = [];
  t.mock.method(f.internal, 'checkedPath', async (_repo: Repository, value: string) => { checked.push(value); return value; });
  const paths = ['new', 'plain', 'old', 'new', 'missing'];

  for (const kind of ['stage', 'unstage'] as const) {
    checked.length = 0;
    await f.internal.perform(f.repo, { kind, paths, token: f.status.token });
    assert.deepEqual(checked, ['old', 'new', 'plain', 'missing']);
    assert.deepEqual(f.commands.at(-1), kind === 'stage'
      ? ['add', '--', ...checked]
      : ['restore', '--staged', '--', ...checked]);
  }
  checked.length = 0;
  await f.internal.perform(f.repo, { kind: 'stage', token: f.status.token });
  assert.deepEqual(checked, ['old', 'new', 'plain']);
  f.status.head = '';
  await f.internal.perform(f.repo, { kind: 'unstage', paths: ['new'], token: f.status.token });
  assert.deepEqual(f.commands.at(-1), ['rm', '--cached', '--ignore-unmatch', '--', 'old', 'new']);
});

test('large bulk path selection indexes the status list once', async (t) => {
  const f = fixture(t);
  const count = 20_000;
  let pathReads = 0;
  const names = Array.from({ length: count }, (_, index) => `file-${index}`);
  f.status.files = names.map((name) => ({
    ...file(name),
    get path() {
      pathReads += 1;
      assert.ok(pathReads <= count * 4, 'status list was repeatedly searched');
      return name;
    },
  }));
  t.mock.method(f.internal, 'checkedPath', async (_repo: Repository, value: string) => value);
  const requested = names.slice().reverse();
  await f.internal.perform(f.repo, { kind: 'stage', paths: requested, token: f.status.token });
  assert.ok(pathReads <= count * 4);
  assert.deepEqual(f.commands[0], ['add', '--', ...requested]);
});

test('stale tokens and invalid expanded rename paths fail before any Git mutation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lingxi-git-path-selection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = await realpath(directory);
  const f = fixture(t, root);
  f.status.files = [file('new', '../outside')];
  await assert.rejects(f.internal.perform(f.repo, { kind: 'stage', paths: ['new'], token: 'stale' }), /Repository changed/);
  await assert.rejects(f.internal.perform(f.repo, { kind: 'stage', paths: ['new'], token: f.status.token }), /Invalid repository path/);
  await symlink(tmpdir(), join(root, 'escape'));
  f.status.files = [file('new', 'escape/outside')];
  await assert.rejects(f.internal.perform(f.repo, { kind: 'unstage', paths: ['new'], token: f.status.token }), /escapes repository/);
  assert.deepEqual(f.commands, []);
});

test('bulk validation uses bounded batches and stops at a failed batch before mutation', async t => {
  const f = fixture(t);
  const paths = Array.from({ length: 2048 }, (_, i) => 'f' + i);
  let active = 0, peak = 0, visited = 0;
  t.mock.method(f.internal, 'checkedPath', async (_repo: Repository, value: string) => {
    ++visited;
    peak = Math.max(++active, peak);
    await Promise.resolve();
    --active;
    if (value === 'invalid') throw new Error('invalid');
    return value;
  });
  for (const kind of ['stage', 'unstage'] as const) {
    await f.internal.perform(f.repo, { kind, paths, token: f.status.token });
    assert.deepEqual(f.commands.at(-1)?.slice(-paths.length), paths);
  }
  assert.ok(peak > 1 && peak <= 32);
  visited = 0;
  paths[33] = 'invalid';
  await assert.rejects(f.internal.perform(f.repo, { kind: 'stage', paths, token: f.status.token }), /invalid/);
  assert.ok(visited > 33 && visited <= 64);
  assert.equal(f.commands.length, 2);
  t.diagnostic(`peak in flight ${peak}, paths checked before failing ${visited}`);
});

test('index token matches the full digest with a bounded read buffer and no stale suffix', async t => {
  const { open, writeFile, rename } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const root = await mkdtemp(join(tmpdir(), 'lingxi-index-token-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = fixture(t, root);
  const repo = { ...f.repo, gitDir: root };
  const service = f.internal as unknown as { token(repo: Repository, files: GitFile[], head: string): Promise<string> };
  const digest = (bytes: Buffer) => createHash('sha256').update('head').update('[]').update(bytes).digest('hex');
  assert.equal(await service.token(repo, [], 'head'), digest(Buffer.alloc(0)));
  const data = Buffer.alloc(4 * 1024 * 1024 + 27, 7);
  const index = join(root, 'index');
  await writeFile(index, data);
  const sample = await open(index, 'r');
  const prototype = Object.getPrototypeOf(sample);
  await sample.close();
  const original = prototype.read;
  let peak = 0;
  let reads = 0;
  let fail = false;
  t.mock.method(prototype, 'read', function(this: typeof sample, buffer: Buffer, ...args: unknown[]) {
    peak = Math.max(peak, buffer.length);
    ++reads;
    if (fail && reads === 2) throw new Error('read interrupted');
    return original.call(this, buffer, ...args);
  });
  assert.equal(await service.token(repo, [], 'head'), digest(data));
  assert.ok(reads > 1 && peak <= 128 * 1024);
  t.diagnostic(`index bytes ${data.length}, reads ${reads}, peak buffer bytes ${peak}`);
  reads = 0; fail = true;
  await assert.rejects(service.token(repo, [], 'head'), /read interrupted/);
  await writeFile(join(root, 'new'), 'new index');
  await rename(join(root, 'new'), index);
  assert.equal(await service.token(repo, [], 'head'), digest(Buffer.from('new index')));
});
